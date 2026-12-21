const {onCall, HttpsError} = require('firebase-functions/v2/https');
const {FieldPath, FieldValue} = require('firebase-admin/firestore');

const slots = ['organizer', 'participant'];
const eventIdPattern = /^[A-Za-z0-9]{20}$/;
const uidPattern = /^[A-Za-z0-9_-]{1,128}$/;
const moscowDate = new Intl.DateTimeFormat('en-CA', {timeZone: 'Europe/Moscow', dateStyle: 'short'});
const moscowLabel = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
});
const calendarDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric'
});
const awardBatchSize = 75;
const fail = (code, message) => { throw new HttpsError(code, message); };
const shortText = (value, limit) => typeof value === 'string' && value.trim().length <= limit ? value.trim() : '';

function time(value, optional = false) {
  if (optional && (value == null || value === '')) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))
    fail('invalid-argument', 'Укажите дату и время по Москве.');
  const ms = Date.parse(value + ':00+03:00');
  if (!Number.isFinite(ms) || new Date(ms + 10800000).toISOString().slice(0, 16) !== value)
    fail('invalid-argument', 'Проверьте дату и время.');
  return ms;
}

function attendanceDay(event, now) {
  return moscowDate.format(event.startsAt) === moscowDate.format(now);
}

function canRegister(event, now) {
  return event.status === 'open' && (event.registrationFrom == null || now >= event.registrationFrom) &&
    (event.registrationUntil == null || now < event.registrationUntil);
}

function eventSummary(id, event, now) {
  const {title, description, startsAt, registrationFrom, registrationUntil, categories, status} = event;
  return {id, title, description, startsAt, registrationFrom, registrationUntil, categories, status,
    registrationOpen: canRegister(event, now)};
}

module.exports = function createEvents({db, authenticate, hasAdminAccess, leadsCouncilSector}) {
  const events = db.collection('campus_events');
  const registrations = db.collection('event_registrations');
  const bindings = db.doc('campus_settings/event_awards');
  const users = db.collection('users');
  const deleted = uid => db.doc('deleted_users/' + uid);
  const registration = (id, uid) => registrations.doc(id + '_' + uid);
  const roster = id => registrations.where('eventId', '==', id);
  const canCreate = person => hasAdminAccess(person) || leadsCouncilSector(person);
  const canManage = (person, uid, event) => hasAdminAccess(person) ||
    (leadsCouncilSector(person) && event.createdBy === uid);
  const canOrganize = (person, entry) => person.role === 'student_council' && entry?.kind === 'organizer';
  const mayFinish = (person, uid, event) => {
    if (!canManage(person, uid, event)) fail('permission-denied', 'Завершить мероприятие может его автор, администратор или председатель.');
  };

  async function actor(reader, uid) {
    const [person, marker] = await reader.getAll(users.doc(uid), deleted(uid));
    if (!person.exists || marker.exists) fail('permission-denied', 'Аккаунт недоступен.');
    return person.data();
  }

  async function eventFor(reader, id) {
    const snapshot = await reader.get(events.doc(id));
    if (!snapshot.exists) fail('not-found', 'Мероприятие не найдено.');
    return snapshot.data();
  }

  function identify(person, id, uid, kind, category = null) {
    return {eventId: id, uid, kind, category, name: person.name || 'Без имени', room: person.room || '',
      present: false, registeredAt: FieldValue.serverTimestamp()};
  }

  function validTemplate(reason) {
    return reason && reason.type === 'credit' && reason.active !== false &&
      Number.isSafeInteger(reason.default_points) && reason.default_points > 0;
  }

  async function finish(uid, id) {
    await db.runTransaction(async tx => {
      const operator = await actor(tx, uid);
      const event = await eventFor(tx, id);
      mayFinish(operator, uid, event);
      if (event.status !== 'open') return;
      const now = Date.now();
      if (now < event.startsAt) fail('failed-precondition', 'Завершить мероприятие можно после его начала.');
      const rules = (await tx.get(bindings)).data() || {};
      if (!slots.every(slot => typeof rules[slot] === 'string' && rules[slot]))
        fail('failed-precondition', 'Администратору нужно назначить оба шаблона автоматизации в БРС.');
      const templates = await tx.getAll(...slots.map(slot => db.doc('brs_reasons/' + rules[slot])));
      if (!templates.every(template => validTemplate(template.data())))
        fail('failed-precondition', 'Проверьте оба шаблона БРС. Нужны активные шаблоны начисления с целым числом баллов.');
      const awards = Object.fromEntries(templates.map((template, index) => [slots[index], {
        id: template.id, name: template.get('name') || 'Мероприятие', points: template.get('default_points')
      }]));
      // Freeze the roster and the award settings before the first payment.
      tx.update(events.doc(id), {status: 'awarding', awards, awardedAt: now, awardedCount: 0, awardCursor: null});
    });

    for (let batch = 0; batch < 4; batch++) {
      const result = await db.runTransaction(async tx => {
        const operator = await actor(tx, uid);
        const event = await eventFor(tx, id);
        mayFinish(operator, uid, event);
        if (event.status === 'closed') return {complete: true, count: event.awardedCount};
        let query = roster(id).orderBy(FieldPath.documentId()).limit(awardBatchSize);
        if (event.awardCursor) query = query.startAfter(event.awardCursor);
        const page = await tx.get(query);
        const recipients = page.docs.filter(doc => doc.get('kind') === 'organizer' || doc.get('present') === true);
        const profiles = recipients.length ? await tx.getAll(...recipients.flatMap(doc => {
          const recipient = doc.get('uid');
          return [users.doc(recipient), deleted(recipient)];
        })) : [];

        let count = event.awardedCount;
        recipients.forEach((registrationDoc, index) => {
          const student = profiles[index * 2];
          if (!student.exists || profiles[index * 2 + 1].exists) return;
          const award = event.awards[registrationDoc.get('kind')];
          const operationId = db.collection('brs_transactions').doc().id;
          const visible = {
            student_uid: student.id, student_name: student.get('name') || '', student_room: student.get('room') || '',
            points: award.points, reason_name: award.name, comment: event.title,
            created_date: calendarDay.format(event.awardedAt), created_label: moscowLabel.format(event.awardedAt),
            created_ms: event.awardedAt, cancelled: false
          };
          const operation = {...visible, reason_id: award.id, created_at: FieldValue.serverTimestamp()};
          tx.create(db.doc('brs_transactions/' + operationId), operation);
          tx.create(db.doc('brs_view/' + operationId), visible);
          tx.create(db.doc('brs_audit/' + operationId), {...operation, created_by: uid,
            created_by_name: operator.name || '', created_by_role: operator.role});
          tx.create(db.doc('brs_manager_ops/' + uid + '/items/' + operationId), operation);
          count++;
        });

        const complete = page.size < awardBatchSize;
        // The cursor and all four BRS projections advance in the same commit.
        tx.update(events.doc(id), {status: complete ? 'closed' : 'awarding', awardedCount: count,
          awardCursor: complete ? null : page.docs.at(-1).id});
        return {complete, count};
      });
      if (result.complete) return result;
    }
    return {complete: false};
  }

  return onCall({timeoutSeconds: 180}, async request => {
    const uid = authenticate(request);
    const input = request.data || {};
    const {action, id} = input;

    if (action === 'list' || action === 'details') {
      return db.runTransaction(async tx => {
        const person = await actor(tx, uid);
        const now = Date.now();
        if (action === 'list') {
          const [upcoming, recent] = await Promise.all([
            tx.get(events.where('startsAt', '>=', now).orderBy('startsAt').limit(30)),
            tx.get(events.where('startsAt', '<', now).orderBy('startsAt', 'desc').limit(30))
          ]);
          return {canCreate: canCreate(person),
            events: [...upcoming.docs, ...recent.docs].map(doc => eventSummary(doc.id, doc.data(), now))};
        }
        if (typeof id !== 'string' || !eventIdPattern.test(id)) fail('invalid-argument', 'Ссылка на мероприятие неверна.');
        const event = await eventFor(tx, id);
        const mine = (await tx.get(registration(id, uid))).data();
        const manage = canManage(person, uid, event);
        const organizer = canOrganize(person, mine) && attendanceDay(event, now);
        const canSeeRoster = manage || organizer;
        const canMark = event.status === 'open' && attendanceDay(event, now) && canSeeRoster;
        const entries = canSeeRoster ? (await tx.get(roster(id))).docs.map(doc => {
          const {uid, name, room, kind, category, present} = doc.data();
          return {uid, name, room, kind, category, present};
        }) : [];
        return {event: eventSummary(id, event, now), mine: mine ? {kind: mine.kind, category: mine.category, present: mine.present} : null,
          manage, canSeeRoster, canMark, canFinish: manage && event.status !== 'closed' && now >= event.startsAt, entries};
      }, {readOnly: true});
    }

    if (action === 'organizers' || action === 'create') {
      return db.runTransaction(async tx => {
        const creator = await actor(tx, uid);
        if (!canCreate(creator))
          fail('permission-denied', 'Мероприятия создают главы секторов, администратор и председатель.');
        if (action === 'create') {
          if (typeof id !== 'string' || !eventIdPattern.test(id))
            fail('invalid-argument', 'Не удалось создать ссылку на мероприятие.');
          const existing = await tx.get(events.doc(id));
          if (existing.exists) {
            if (existing.get('createdBy') === uid) return {id};
            fail('already-exists', 'Ссылка уже занята. Откройте новую форму мероприятия.');
          }
        }
        const organizerQuery = hasAdminAccess(creator) ? users.where('role', '==', 'student_council')
          : users.where('council_sector', '==', creator.council_sector);
        const people = (await tx.get(organizerQuery)).docs.filter(doc => doc.id !== uid &&
          doc.get('role') === 'student_council' && ['head', 'member'].includes(doc.get('council_position')));
        const candidateList = [{uid, name: creator.name || '', head: true},
          ...people.map(doc => ({uid: doc.id, name: doc.get('name') || '', head: false}))];
        if (action === 'organizers') {
          return {people: candidateList};
        }
        const title = shortText(input.title, 120), description = shortText(input.description, 2500);
        const startsAt = time(input.startsAt), registrationFrom = time(input.registrationFrom, true);
        const registrationUntil = time(input.registrationUntil, true);
        const categories = Array.isArray(input.categories) ? input.categories.map(name => shortText(name, 60)) : [];
        const organizerIds = input.organizers;
        if (!title || !description || startsAt <= Date.now() ||
            (registrationFrom != null && registrationUntil != null && registrationFrom >= registrationUntil) ||
            categories.length > 12 || categories.some(name => !name) ||
            new Set(categories.map(name => name.toLowerCase())).size !== categories.length ||
            !Array.isArray(organizerIds) || organizerIds.length > 450 ||
            organizerIds.some(id => typeof id !== 'string' || !uidPattern.test(id)))
          fail('invalid-argument', 'Проверьте название, описание, даты, категории и организаторов.');
        const selected = [...new Set([uid, ...organizerIds])];
        const byId = new Map([[uid, creator], ...people.map(doc => [doc.id, doc.data()])]);
        if (selected.some(id => !byId.has(id)))
          fail('invalid-argument', 'Выберите организаторов из доступного состава студсовета.');
        const markers = await tx.getAll(...selected.map(deleted));
        if (markers.some(marker => marker.exists)) fail('failed-precondition', 'Состав сектора изменился. Обновите список.');
        const ref = events.doc(id);
        tx.create(ref, {title, description, startsAt, registrationFrom, registrationUntil,
          categories: categories.length ? categories : ['Участник'], status: 'open', createdBy: uid});
        for (const organizer of selected)
          tx.create(registration(ref.id, organizer), identify(byId.get(organizer), ref.id, organizer, 'organizer'));
        return {id: ref.id};
      });
    }

    if (action === 'getAutomation' || action === 'setAutomation') {
      return db.runTransaction(async tx => {
        if (!hasAdminAccess(await actor(tx, uid))) fail('permission-denied', 'Доступно администратору и председателю.');
        const current = (await tx.get(bindings)).data() || {};
        if (action === 'getAutomation') return {slots: current};
        const {reasonId, slot} = input;
        if (typeof reasonId !== 'string' || !uidPattern.test(reasonId) || !['', ...slots].includes(slot))
          fail('invalid-argument', 'Выберите шаблон и вид автоматизации.');
        const reason = await tx.get(db.doc('brs_reasons/' + reasonId));
        if (!reason.exists || (slot && !validTemplate(reason.data())))
          fail('failed-precondition', 'Выберите активный шаблон начисления с целым числом баллов.');
        const next = Object.fromEntries(slots.filter(key => current[key] && current[key] !== reasonId).map(key => [key, current[key]]));
        if (slot) next[slot] = reasonId;
        tx.set(bindings, next);
        return {slots: next};
      });
    }

    if (!['join', 'attendance', 'finish'].includes(action) || typeof id !== 'string' || !eventIdPattern.test(id))
      fail('invalid-argument', 'Неизвестное действие или неверная ссылка.');
    if (action === 'finish') return finish(uid, id);

    return db.runTransaction(async tx => {
      const person = await actor(tx, uid);
      const event = await eventFor(tx, id);
      const mine = await tx.get(registration(id, uid));
      if (action === 'join') {
        if (mine.exists) return {joined: true};
        if (!canRegister(event, Date.now())) fail('failed-precondition', 'Запись на мероприятие сейчас закрыта.');
        const category = event.categories.length === 1 ? event.categories[0] : input.category;
        if (!event.categories.includes(category)) fail('invalid-argument', 'Выберите категорию участия.');
        tx.create(mine.ref, identify(person, id, uid, 'participant', category));
        return {joined: true};
      }

      if (!(canManage(person, uid, event) || canOrganize(person, mine.data())))
        fail('permission-denied', 'Явку могут отмечать организаторы.');
      if (event.status !== 'open' || !attendanceDay(event, Date.now()))
        fail('failed-precondition', 'Отметить явку можно в день мероприятия до его завершения.');
      if (typeof input.target !== 'string' || !uidPattern.test(input.target) || typeof input.present !== 'boolean')
        fail('invalid-argument', 'Проверьте участника и отметку явки.');
      const [entry, marker] = await tx.getAll(registration(id, input.target), deleted(input.target));
      if (marker.exists || entry.get('kind') !== 'participant') fail('not-found', 'Запись участника не найдена.');
      tx.update(entry.ref, {present: input.present});
      return {present: input.present};
    });
  });
};
