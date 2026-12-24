const {onCall, HttpsError} = require('firebase-functions/v2/https');
const {FieldPath, FieldValue} = require('firebase-admin/firestore');

const awardSlots = ['organizer', 'participant'];
const slots = [...awardSlots, 'noShow'];
const noShowPoints = 10;
const withdrawalWindowMs = 24 * 60 * 60 * 1000;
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

function withdrawalDeadline(event) {
  return event.startsAt - withdrawalWindowMs;
}

function awardSlot(entry) {
  if (entry.kind === 'organizer') return 'organizer';
  if (entry.present === true) return 'participant';
  return entry.acceptedNoShowTerms === true ? 'noShow' : null;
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
  const canOrganize = entry => entry?.kind === 'organizer';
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

  function validTemplate(reason, slot) {
    if (!reason || reason.active === false) return false;
    if (slot === 'noShow') return reason.type === 'debit' && reason.default_points === noShowPoints;
    return reason.type === 'credit' && Number.isSafeInteger(reason.default_points) && reason.default_points > 0;
  }

  async function finish(uid, id) {
    await db.runTransaction(async tx => {
      const operator = await actor(tx, uid);
      const event = await eventFor(tx, id);
      mayFinish(operator, uid, event);
      if (event.status === 'deleting') fail('failed-precondition', 'Мероприятие удаляется.');
      if (event.status !== 'open') return;
      const now = Date.now();
      if (now < event.startsAt) fail('failed-precondition', 'Завершить мероприятие можно после его начала.');
      const rules = (await tx.get(bindings)).data() || {};
      if (!awardSlots.every(slot => typeof rules[slot] === 'string' && rules[slot]))
        fail('failed-precondition', 'Администратору нужно назначить оба шаблона автоматизации в БРС.');
      const activeSlots = [...awardSlots];
      const consented = await tx.get(roster(id).where('acceptedNoShowTerms', '==', true).where('present', '==', false).limit(1));
      if (!consented.empty) {
        if (!rules.noShow) fail('failed-precondition', 'Назначьте в БРС шаблон списания 10 баллов за неявку.');
        activeSlots.push('noShow');
      }
      const templates = await tx.getAll(...activeSlots.map(slot => db.doc('brs_reasons/' + rules[slot])));
      const awards = Object.fromEntries(templates.map((template, index) => {
        const slot = activeSlots[index];
        if (!validTemplate(template.data(), slot)) fail('failed-precondition', slot === 'noShow'
          ? 'Для неявки нужен активный шаблон списания 10 баллов.'
          : 'Проверьте активные шаблоны начисления за организацию и участие.');
        const points = slot === 'noShow' ? -noShowPoints : template.get('default_points');
        return [slot, {id: template.id, name: template.get('name') || 'Мероприятие', points}];
      }));
      // Freeze the roster and the award settings before the first payment.
      tx.update(events.doc(id), {status: 'awarding', awards, awardedAt: now, awardedCount: 0, awardCursor: null});
    });

    for (let batch = 0; batch < 4; batch++) {
      const result = await db.runTransaction(async tx => {
        const operator = await actor(tx, uid);
        const event = await eventFor(tx, id);
        mayFinish(operator, uid, event);
        if (event.status === 'closed') return {complete: true, count: event.awardedCount};
        if (event.status !== 'awarding') fail('failed-precondition', 'Мероприятие недоступно для начисления.');
        let query = roster(id).orderBy(FieldPath.documentId()).limit(awardBatchSize);
        if (event.awardCursor) query = query.startAfter(event.awardCursor);
        const page = await tx.get(query);
        const recipients = page.docs.filter(doc => event.awards[awardSlot(doc.data())]);
        const profiles = recipients.length ? await tx.getAll(...recipients.flatMap(doc => {
          const recipient = doc.get('uid');
          return [users.doc(recipient), deleted(recipient)];
        })) : [];

        let count = event.awardedCount;
        recipients.forEach((registrationDoc, index) => {
          const student = profiles[index * 2];
          if (!student.exists || profiles[index * 2 + 1].exists) return;
          const award = event.awards[awardSlot(registrationDoc.data())];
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

  async function deleteEvent(uid, id) {
    const ref = events.doc(id);
    const exists = await db.runTransaction(async tx => {
      if (!hasAdminAccess(await actor(tx, uid)))
        fail('permission-denied', 'Удалять мероприятия могут администратор и председатель.');
      const event = await tx.get(ref);
      if (!event.exists) return false;
      if (event.get('status') === 'deleting') return true;
      if (event.get('status') !== 'closed')
        fail('failed-precondition', 'Удалить можно только завершённое мероприятие.');
      tx.update(ref, {status: 'deleting'});
      return true;
    });
    if (!exists) return {deleted: true};

    while (true) {
      const complete = await db.runTransaction(async tx => {
        if ((await tx.get(ref)).get('status') !== 'deleting') return true;
        const page = await tx.get(roster(id).limit(200));
        for (const entry of page.docs) tx.delete(entry.ref);
        if (page.size < 200) tx.delete(ref);
        return page.size < 200;
      });
      if (complete) return {deleted: true};
    }
  }

  return onCall({timeoutSeconds: 180}, async request => {
    const uid = authenticate(request);
    const input = request.data || {};
    const {action, id} = input;

    if (['home', 'list', 'details'].includes(action)) {
      return db.runTransaction(async tx => {
        const person = await actor(tx, uid);
        const now = Date.now();
        if (action === 'home') {
          // Events may only be finished or deleted after their start.
          const upcoming = events.where('startsAt', '>=', now).orderBy('startsAt');
          const preview = await tx.get(upcoming.limit(2));
          if (preview.empty) return {feature: null, remaining: 0};
          const nearest = preview.docs[0];
          const [mine, total] = await Promise.all([
            tx.get(registration(nearest.id, uid)),
            preview.size > 1 ? tx.get(upcoming.count()) : null
          ]);
          return {
            feature: {...eventSummary(nearest.id, nearest.data(), now), membership: mine.get('kind') || null},
            remaining: total ? total.data().count - 1 : 0
          };
        }
        if (action === 'list') {
          const [upcoming, recent, mine] = await Promise.all([
            tx.get(events.where('startsAt', '>=', now).orderBy('startsAt').limit(30)),
            tx.get(events.where('startsAt', '<', now).orderBy('startsAt', 'desc').limit(30)),
            tx.get(registrations.where('uid', '==', uid).select('eventId', 'kind'))
          ]);
          const membership = new Map(mine.docs.map(doc => [doc.get('eventId'), doc.get('kind')]));
          return {canCreate: canCreate(person),
            events: [...upcoming.docs, ...recent.docs]
              .filter(doc => doc.get('status') !== 'deleting' || hasAdminAccess(person))
              .map(doc => ({...eventSummary(doc.id, doc.data(), now), membership: membership.get(doc.id) || null}))};
        }
        if (typeof id !== 'string' || !eventIdPattern.test(id)) fail('invalid-argument', 'Ссылка на мероприятие неверна.');
        const event = await eventFor(tx, id);
        const admin = hasAdminAccess(person);
        if (event.status === 'deleting' && !admin) fail('not-found', 'Мероприятие не найдено.');
        const mine = (await tx.get(registration(id, uid))).data();
        const manage = canManage(person, uid, event);
        const organizer = canOrganize(mine) && attendanceDay(event, now);
        const canSeeRoster = manage || organizer;
        const canMark = event.status === 'open' && attendanceDay(event, now) && canSeeRoster;
        const entries = canSeeRoster ? (await tx.get(roster(id))).docs.map(doc => {
          const {uid, name, room, kind, category, present} = doc.data();
          return {uid, name, room, kind, category, present};
        }) : [];
        return {event: eventSummary(id, event, now), mine: mine ? {kind: mine.kind, category: mine.category, present: mine.present} : null,
          manage, canSeeRoster, canMark,
          canFinish: manage && ['open', 'awarding'].includes(event.status) && now >= event.startsAt,
          canDelete: admin && ['closed', 'deleting'].includes(event.status),
          withdrawUntil: event.status === 'open' && mine?.kind === 'participant' && now <= withdrawalDeadline(event)
            ? withdrawalDeadline(event) : null,
          entries};
      }, {readOnly: true});
    }

    if (['organizers', 'organizerDirectory', 'create'].includes(action)) {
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
        if (action !== 'create') {
          let candidates = users;
          if (action === 'organizers') candidates = hasAdminAccess(creator)
            ? users.where('role', '==', 'student_council')
            : users.where('council_sector', '==', creator.council_sector);
          const people = (await tx.get(candidates.select('name', 'room', 'role'))).docs
            .filter(doc => doc.id !== uid && ['resident', 'student_council', 'admin'].includes(doc.get('role')))
            .map(doc => ({uid: doc.id, name: doc.get('name') || '', room: doc.get('room') || ''}));
          return {people: [{uid, name: creator.name || '', head: true}, ...people]};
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
        const records = await tx.getAll(...selected.flatMap(person => [users.doc(person), deleted(person)]));
        const people = selected.map((person, index) => {
          const profile = records[index * 2].data();
          if (!['resident', 'student_council', 'admin'].includes(profile?.role) || records[index * 2 + 1].exists)
            fail('failed-precondition', 'Один из организаторов недоступен. Обновите список.');
          return profile;
        });
        const ref = events.doc(id);
        tx.create(ref, {title, description, startsAt, registrationFrom, registrationUntil,
          categories: categories.length ? categories : ['Участник'], status: 'open', createdBy: uid});
        selected.forEach((organizer, index) =>
          tx.create(registration(ref.id, organizer), identify(people[index], ref.id, organizer, 'organizer')));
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
        if (!reason.exists || (slot && !validTemplate(reason.data(), slot)))
          fail('failed-precondition', slot === 'noShow' ? 'Выберите активный шаблон списания 10 баллов.'
            : 'Выберите активный шаблон начисления с целым числом баллов.');
        const next = Object.fromEntries(slots.filter(key => current[key] && current[key] !== reasonId).map(key => [key, current[key]]));
        if (slot) next[slot] = reasonId;
        tx.set(bindings, next);
        return {slots: next};
      });
    }

    if (!['join', 'withdraw', 'attendance', 'finish', 'delete'].includes(action) ||
        typeof id !== 'string' || !eventIdPattern.test(id))
      fail('invalid-argument', 'Неизвестное действие или неверная ссылка.');
    if (action === 'finish') return finish(uid, id);
    if (action === 'delete') return deleteEvent(uid, id);

    return db.runTransaction(async tx => {
      const person = await actor(tx, uid);
      const event = await eventFor(tx, id);
      const mine = await tx.get(registration(id, uid));
      if (action === 'join') {
        if (mine.exists) return {joined: true};
        if (!canRegister(event, Date.now())) fail('failed-precondition', 'Запись на мероприятие сейчас закрыта.');
        if (input.acceptedNoShowTerms !== true)
          fail('failed-precondition', 'Подтвердите условия участия. При необходимости обновите страницу.');
        const category = event.categories.length === 1 ? event.categories[0] : input.category;
        if (!event.categories.includes(category)) fail('invalid-argument', 'Выберите категорию участия.');
        tx.create(mine.ref, {...identify(person, id, uid, 'participant', category), acceptedNoShowTerms: true});
        return {joined: true};
      }

      if (action === 'withdraw') {
        if (!mine.exists) return {withdrawn: true};
        if (mine.get('kind') !== 'participant' || event.status !== 'open' || Date.now() > withdrawalDeadline(event))
          fail('failed-precondition', 'Отказаться можно не позднее чем за сутки до начала.');
        tx.delete(mine.ref);
        return {withdrawn: true};
      }

      if (!(canManage(person, uid, event) || canOrganize(mine.data())))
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
