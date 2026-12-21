const {onCall, HttpsError} = require('firebase-functions/v2/https');
const {onSchedule} = require('firebase-functions/v2/scheduler');
const {initializeApp} = require('firebase-admin/app');
const {getAuth} = require('firebase-admin/auth');
const {getFirestore, FieldValue} = require('firebase-admin/firestore');

initializeApp();
const db = getFirestore();
const auth = getAuth();

function isCouncilChair(user) {
  return user?.role === 'student_council' && user.council_position === 'chair';
}

function hasAdminAccess(user) {
  return user?.role === 'admin' || isCouncilChair(user);
}

function isFloorSteward(user) {
  return user?.role === 'student_council' && user.council_position === 'floor_steward';
}

async function removeMatching(collection, field, uid) {
  while (true) {
    const snap = await db.collection(collection).where(field, '==', uid).limit(300).get();
    if (snap.empty) return;
    const batch = db.batch();
    for (const item of snap.docs) batch.delete(item.ref);
    await batch.commit();
  }
}

async function anonymizeMatching(collection, field, uid, patch) {
  while (true) {
    const snap = await db.collection(collection).where(field, '==', uid).limit(300).get();
    if (snap.empty) return;
    const batch = db.batch();
    for (const item of snap.docs) batch.update(item.ref, patch);
    await batch.commit();
  }
}

async function eraseStudent(uid) {
  const marker = db.doc(`deleted_users/${uid}`);
  await marker.set({status: 'deleting', updated_at: FieldValue.serverTimestamp()}, {merge: true});

  // Revoke access before deleting related documents. A repeated call is safe.
  try { await auth.deleteUser(uid); }
  catch (error) { if (error.code !== 'auth/user-not-found') throw error; }

  // Remove each reservation and its occupancy marker in the same commit.
  while (true) {
    const bookings = await db.collection('bookings').where('uid', '==', uid).limit(200).get();
    if (bookings.empty) break;
    const batch = db.batch();
    for (const booking of bookings.docs) {
      batch.delete(booking.ref);
      batch.delete(db.doc(`laundry_slots/${booking.id}`));
    }
    await batch.commit();
  }
  await removeMatching('booking_history', 'uid', uid);
  for (const collection of ['bookings', 'booking_history']) {
    await anonymizeMatching(collection, 'booked_by', uid, {
      booked_by: FieldValue.delete(), booked_by_role: FieldValue.delete()
    });
  }
  await anonymizeMatching('booking_history', 'cancelled_by', uid, {
    cancelled_by: FieldValue.delete()
  });
  await removeMatching('event_registrations', 'uid', uid);
  await anonymizeMatching('campus_events', 'createdBy', uid, {createdBy: FieldValue.delete()});
  for (const collection of ['brs_transactions', 'brs_audit', 'brs_view']) {
    await removeMatching(collection, 'student_uid', uid);
  }
  await anonymizeMatching('brs_audit', 'created_by', uid, {
    created_by: FieldValue.delete(), created_by_name: FieldValue.delete(),
    created_by_role: FieldValue.delete()
  });
  for (const collection of ['brs_audit', 'brs_transactions']) {
    await anonymizeMatching(collection, 'cancelled_by', uid, {
      cancelled_by: FieldValue.delete(), cancelled_by_name: FieldValue.delete()
    });
  }

  // Copies of a resident's operations may belong to multiple BRS managers.
  const managers = await db.collection('brs_manager_ops').listDocuments();
  for (const manager of managers) {
    while (true) {
      const snap = await manager.collection('items').where('cancelled_by', '==', uid).limit(300).get();
      if (snap.empty) break;
      const batch = db.batch();
      for (const item of snap.docs) batch.update(item.ref, {
        cancelled_by: FieldValue.delete(), cancelled_by_name: FieldValue.delete()
      });
      await batch.commit();
    }
    while (true) {
      const snap = await manager.collection('items').where('student_uid', '==', uid).limit(300).get();
      if (snap.empty) break;
      const batch = db.batch();
      for (const item of snap.docs) batch.delete(item.ref);
      await batch.commit();
    }
  }
  await db.recursiveDelete(db.doc(`brs_manager_ops/${uid}`));
  await db.doc(`brs_profiles/${uid}`).delete();
  await db.doc(`users/${uid}`).delete();

  // Verify the known collections before reporting success.
  for (const collection of ['bookings', 'booking_history']) {
    for (const field of ['uid', 'booked_by']) {
      if (!(await db.collection(collection).where(field, '==', uid).limit(1).get()).empty)
        throw new Error(`Remaining ${collection} record`);
    }
  }
  if (!(await db.collection('booking_history').where('cancelled_by', '==', uid).limit(1).get()).empty)
    throw new Error('Remaining booking cancellation author');
  if (!(await db.collection('event_registrations').where('uid', '==', uid).limit(1).get()).empty)
    throw new Error('Remaining event registration');
  for (const collection of ['brs_transactions', 'brs_audit', 'brs_view']) {
    if (!(await db.collection(collection).where('student_uid', '==', uid).limit(1).get()).empty)
      throw new Error(`Remaining ${collection} record`);
  }
  if (!(await db.collection('brs_audit').where('created_by', '==', uid).limit(1).get()).empty)
    throw new Error('Remaining BRS author');
  for (const collection of ['brs_audit', 'brs_transactions']) {
    if (!(await db.collection(collection).where('cancelled_by', '==', uid).limit(1).get()).empty)
      throw new Error(`Remaining ${collection} cancellation author`);
  }
  for (const manager of managers) {
    if (!(await manager.collection('items').where('student_uid', '==', uid).limit(1).get()).empty)
      throw new Error('Remaining manager record');
    if (!(await manager.collection('items').where('cancelled_by', '==', uid).limit(1).get()).empty)
      throw new Error('Remaining manager cancellation author');
  }
  await marker.set({status: 'complete', completed_at: FieldValue.serverTimestamp()}, {merge: true});
}

exports.deleteResident = onCall({timeoutSeconds: 540}, async (request) => {
  const actor = request.auth?.uid;
  const uid = request.data?.uid;
  if (!actor) throw new HttpsError('unauthenticated', 'Войдите в аккаунт.');
  if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) || uid === actor)
    throw new HttpsError('invalid-argument', 'Неверный аккаунт для удаления.');
  const markerRef = db.doc(`deleted_users/${uid}`);
  await db.runTransaction(async tx => {
    const [actorDoc, actorDeleted, target, marker] = await tx.getAll(db.doc(`users/${actor}`),
      db.doc(`deleted_users/${actor}`), db.doc(`users/${uid}`), markerRef);
    if (actorDeleted.exists || !hasAdminAccess(actorDoc.data()) ||
        (isCouncilChair(actorDoc.data()) && target.get('role') === 'admin')) {
      throw new HttpsError('permission-denied', 'Нет права удалить этот аккаунт.');
    }
    if (!target.exists && !marker.exists) throw new HttpsError('not-found', 'Жилец не найден.');
    tx.set(markerRef, {status: 'deleting', updated_at: FieldValue.serverTimestamp()}, {merge: true});
  });
  try {
    await eraseStudent(uid);
    return {complete: true};
  } catch (error) {
    console.error('Resident deletion failed', {uid, error});
    throw new HttpsError('internal', 'Удаление не завершено. Повторите попытку.');
  }
});

exports.retryResidentDeletions = onSchedule('every 24 hours', async () => {
  const pending = await db.collection('deleted_users').where('status', '==', 'deleting').get();
  for (const item of pending.docs) {
    try { await eraseStudent(item.id); }
    catch (error) { console.error('Scheduled resident deletion failed', {uid: item.id, error}); }
  }
});

const laundryClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const laundrySlotId = /^\d{4}-\d{2}-\d{2}_(?:0[6-9]|1[0-9]|2[0-2])00_m[1-5]$/;

function laundryNow() {
  const parts = Object.fromEntries(laundryClock.formatToParts(new Date()).map(p => [p.type, p.value]));
  return {date: `${parts.year}-${parts.month}-${parts.day}`, minutes: +parts.hour * 60 + +parts.minute};
}

function laundryActor(request) {
  if (!request.auth?.uid) throw new HttpsError('unauthenticated', 'Войдите в аккаунт.');
  return request.auth.uid;
}

exports.reserveLaundry = onCall(async request => {
  const actor = laundryActor(request);
  const {slots, targetUid = actor} = request.data || {};
  if (!Array.isArray(slots) || slots.length < 1 || slots.length > 20 ||
      typeof targetUid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(targetUid)) {
    throw new HttpsError('invalid-argument', 'Проверьте выбранные записи.');
  }

  return db.runTransaction(async tx => {
    const actorRef = db.doc(`users/${actor}`);
    const actorDoc = await tx.get(actorRef);
    const actorData = actorDoc.data();
    const other = targetUid !== actor;
    const target = other ? (await tx.get(db.doc(`users/${targetUid}`))).data() : actorData;
    if (!actorData || (await tx.get(db.doc(`deleted_users/${actor}`))).exists ||
        (other && (await tx.get(db.doc(`deleted_users/${targetUid}`))).exists)) {
      throw new HttpsError('permission-denied', 'Аккаунт недоступен.');
    }
    const admin = hasAdminAccess(actorData);
    const council = actorData.role === 'student_council';
    if (other && !admin && !leadsCouncilSector(actorData)) {
      throw new HttpsError('permission-denied', 'Нет права записывать этого жильца.');
    }
    if (!target?.name || !target.room || (other && target.role === 'admin')) {
      throw new HttpsError('failed-precondition', 'Профиль жильца недоступен или не заполнен.');
    }

    const now = laundryNow();
    const today = new Date(`${now.date}T00:00:00Z`);
    const lastDay = new Date(today);
    lastDay.setUTCDate(today.getUTCDate() + ({4: 3, 5: 2}[today.getUTCDay()] || 1));
    const records = slots.map(slot => {
      const {date, h, m} = slot || {};
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          !Number.isInteger(h) || h < 6 || h > 22 || !Number.isInteger(m) || m < 1 || m > 5) {
        throw new HttpsError('invalid-argument', 'Неверное время или машина.');
      }
      const day = new Date(`${date}T00:00:00Z`);
      if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== date ||
          day < today || day > lastDay || (date === now.date && now.minutes >= h * 60 + 30)) {
        throw new HttpsError('failed-precondition', 'Это время уже недоступно.');
      }
      const weekend = [0, 6].includes(day.getUTCDay());
      if ((!admin && !council && weekend) || (other && !admin && !weekend)) {
        throw new HttpsError('permission-denied', 'Не хватает прав для этого времени.');
      }
      const hour = String(h).padStart(2, '0');
      const id = `${date}_${hour}00_m${m}`;
      return {id, publicSlot: {date, start_time: `${hour}:00`, machine_number: m}};
    });
    if (new Set(records.map(record => record.id)).size !== records.length) {
      throw new HttpsError('invalid-argument', 'Выбраны повторяющиеся ячейки.');
    }

    if (!admin) {
      const bookings = db.collection('bookings');
      const created = await tx.get(bookings.where('booked_by', '==', actor));
      const owned = await tx.get(bookings.where('uid', '==', actor));
      const existing = [...created.docs, ...owned.docs.filter(doc => !doc.get('booked_by'))];
      const active = existing.filter(doc => {
        const {date, start_time} = doc.data();
        return date > now.date || (date === now.date && now.minutes < parseInt(start_time, 10) * 60 + 30);
      });
      const max = council ? 20 : 10;
      if (active.length + records.length > max) {
        throw new HttpsError('resource-exhausted', `Максимум ${max} активных записей.`);
      }
    }

    const refs = records.flatMap(({id}) => [db.doc(`bookings/${id}`), db.doc(`laundry_slots/${id}`)]);
    if ((await tx.getAll(...refs)).some(doc => doc.exists)) {
      throw new HttpsError('already-exists', 'Это время уже занято.');
    }
    records.forEach(({id, publicSlot}, i) => {
      tx.create(refs[i * 2], {
        ...publicSlot, booking_id: id, uid: targetUid, booked_by: actor,
        booked_by_role: actorData.role, booked_for_other: other, status: 'active',
        name: target.name, room: target.room, created_at: FieldValue.serverTimestamp()
      });
      tx.create(refs[i * 2 + 1], publicSlot);
    });
    // Serialize concurrent reservations by the same account so they share one limit.
    if (!admin) tx.update(actorRef, {last_laundry_booking_at: FieldValue.serverTimestamp()});
    return {count: records.length};
  });
});

exports.cancelLaundry = onCall(async request => {
  const actor = laundryActor(request);
  const id = request.data?.id;
  if (typeof id !== 'string' || !laundrySlotId.test(id)) {
    throw new HttpsError('invalid-argument', 'Неверная запись.');
  }
  const booking = db.doc(`bookings/${id}`);
  const slot = db.doc(`laundry_slots/${id}`);
  const history = db.collection('booking_history').doc();

  return db.runTransaction(async tx => {
    const snapshot = await tx.get(booking);
    if (!snapshot.exists) throw new HttpsError('not-found', 'Запись уже недоступна.');
    const data = snapshot.data();
    const profile = await tx.get(db.doc(`users/${actor}`));
    const role = profile.data()?.role;
    if ((await tx.get(db.doc(`deleted_users/${actor}`))).exists ||
        !(data.uid === actor || hasAdminAccess(profile.data()) || (role === 'student_council' && data.booked_by === actor))) {
      throw new HttpsError('permission-denied', 'Нет права отменить эту запись.');
    }
    if ((await tx.get(db.doc(`deleted_users/${data.uid}`))).exists) {
      throw new HttpsError('not-found', 'Запись уже недоступна.');
    }
    const createdAt = data.created_at;
    const revision = createdAt ? `${createdAt.seconds}:${createdAt.nanoseconds}` : null;
    if (request.data.revision !== revision) {
      throw new HttpsError('failed-precondition', 'Запись изменилась. Откройте её заново.');
    }

    tx.create(history, {
      uid: data.uid, booked_by: data.booked_by || data.uid, name: data.name || '',
      room: data.room || '', date: data.date, start_time: data.start_time,
      machine_number: data.machine_number, history_id: history.id, booking_id: id,
      status: 'cancelled', cancelled_by: actor, cancelled_at: FieldValue.serverTimestamp()
    });
    tx.delete(booking);
    tx.delete(slot);
    return {complete: true};
  });
});

exports.listResidentDirectory = onCall(async request => {
  const uid = laundryActor(request);
  const [actor, deleted] = await db.getAll(db.doc(`users/${uid}`), db.doc(`deleted_users/${uid}`));
  const person = actor.data();
  const admin = hasAdminAccess(person), head = leadsCouncilSector(person), steward = isFloorSteward(person);
  if (deleted.exists || !(admin || head || steward)) {
    throw new HttpsError('permission-denied', 'Нет доступа к базе жильцов.');
  }
  const fields = ['name', 'room', 'group', 'account_verified', 'role', 'resident_badge', 'council_position', 'council_sector', 'council_floors'];
  const includeContacts = request.data?.includeContacts === true;
  if (includeContacts) fields.push('phone', 'email');
  const snapshot = await db.collection('users').select(...fields).get();
  return {residents: snapshot.docs.map(record => {
    const {phone, email, ...resident} = record.data();
    const canSeeContacts = includeContacts && (admin || (head && resident.role !== 'admin') ||
      (steward && canVerifyOnFloor(person, resident)));
    return {id: record.id, ...resident, ...(canSeeContacts ? {phone: phone || '', email: email || ''} : {})};
  })};
});

exports.cancelBrsOperation = onCall(async request => {
  const uid = laundryActor(request);
  const id = request.data?.id;
  const reason = typeof request.data?.reason === 'string' ? request.data.reason.trim() : '';
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || !reason || reason.length > 2000) {
    throw new HttpsError('invalid-argument', 'Укажите причину отмены (до 2000 символов).');
  }
  return db.runTransaction(async tx => {
    const actorRef = db.doc(`users/${uid}`);
    const publicRef = db.doc(`brs_transactions/${id}`);
    const auditRef = db.doc(`brs_audit/${id}`);
    const viewRef = db.doc(`brs_view/${id}`);
    const [actor, deleted, entry, audit, view] = await tx.getAll(
      actorRef, db.doc(`deleted_users/${uid}`), publicRef, auditRef, viewRef
    );
    const admin = hasAdminAccess(actor.data());
    if (deleted.exists || !(admin ||
        (leadsCouncilSector(actor.data()) && audit.get('created_by') === uid))) {
      throw new HttpsError('permission-denied', 'Нет права отменять эту операцию.');
    }
    const recipient = entry.get('student_uid');
    if (!entry.exists || typeof recipient !== 'string' || !recipient ||
        (await tx.get(db.doc(`deleted_users/${recipient}`))).exists) {
      throw new HttpsError('not-found', 'Операция недоступна.');
    }
    if (entry.get('cancelled') === true) {
      throw new HttpsError('failed-precondition', 'Операция уже отменена. Обновите историю.');
    }
    const author = audit.get('created_by');
    const manager = typeof author === 'string' && author
      ? await tx.get(db.doc(`brs_manager_ops/${author}/items/${id}`)) : null;
    const visible = {cancelled: true, cancelled_reason: reason, cancelled_at: FieldValue.serverTimestamp()};
    const clearIdentity = {cancelled_by: FieldValue.delete(), cancelled_by_name: FieldValue.delete()};
    tx.update(publicRef, {...visible, ...clearIdentity});
    if (view.exists) tx.update(viewRef, {cancelled: true, ...clearIdentity});
    if (manager?.exists) tx.update(manager.ref, {...visible, ...clearIdentity});
    const privatePatch = {...visible, cancelled_by: uid, cancelled_by_name: actor.get('name') || ''};
    if (audit.exists) tx.update(auditRef, privatePatch);
    else tx.create(auditRef, {...entry.data(), ...privatePatch});
    return {complete: true};
  });
});

const councilSectors = new Set(['culture', 'info', 'ssb', 'sport', 'sanitary', 'international']);
const councilFields = ['name', 'room', 'role', 'council_sector', 'council_position', 'council_floors'];
const councilPermissions = ['brs_access', 'brs_manage', 'brs_cancel', 'view_students', 'view_brs'];

function leadsCouncilSector(person) {
  return person?.role === 'student_council' && person.council_position === 'head'
    && councilSectors.has(person.council_sector);
}

exports.getCouncilTeam = onCall(async request => {
  const uid = laundryActor(request);
  const room = request.data?.room;
  if (room != null && (typeof room !== 'string' || !/^(?:[2-9]|1[0-6])\.[1-5]\.[1-4]$/.test(room))) {
    throw new HttpsError('invalid-argument', 'Введите точный номер комнаты.');
  }
  return db.runTransaction(async tx => {
    const users = db.collection('users');
    const [actor, deleted] = await tx.getAll(users.doc(uid), db.doc('deleted_users/' + uid));
    const chair = isCouncilChair(actor.data());
    if (deleted.exists || !(chair || leadsCouncilSector(actor.data()))) {
      throw new HttpsError('permission-denied', 'Нет доступа к управлению сектором.');
    }
    const sector = actor.get('council_sector');
    const matches = room ? users.where('room', '==', room)
      : chair ? users.where('role', '==', 'student_council')
      : users.where('council_sector', '==', sector);
    const list = await tx.get(matches.select(...councilFields));
    return {people: list.docs.filter(record => room
      ? record.get('role') === 'resident'
      : record.get('role') === 'student_council' && (chair || record.get('council_sector') === sector))
      .map(record => ({id: record.id, ...record.data()}))};
  }, {readOnly: true});
});

exports.setCouncilAssignment = onCall(async request => {
  const uid = laundryActor(request);
  const {targetUid, position, sector = null, floors = [], transferChair = false} = request.data || {};
  if (typeof targetUid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(targetUid) ||
      !['resident', 'unassigned', 'member', 'head', 'chair', 'floor_steward'].includes(position)) {
    throw new HttpsError('invalid-argument', 'Проверьте назначение.');
  }
  const inSector = position === 'member' || position === 'head';
  if (inSector ? !councilSectors.has(sector) : sector !== null) {
    throw new HttpsError('invalid-argument', 'Выберите сектор.');
  }
  if (!Array.isArray(floors) || floors.length > 15 ||
      floors.some(floor => !Number.isInteger(floor) || floor < 2 || floor > 16) ||
      (position === 'floor_steward' ? floors.length === 0 : floors.length !== 0)) {
    throw new HttpsError('invalid-argument', 'Укажите жилые этажи от 2 до 16.');
  }

  return db.runTransaction(async tx => {
    const users = db.collection('users');
    const targetRef = users.doc(targetUid);
    const lock = db.doc('council_admin/assignments');
    const [actorDoc, targetDoc, actorDeleted, targetDeleted] = await tx.getAll(
      users.doc(uid), targetRef, db.doc('deleted_users/' + uid), db.doc('deleted_users/' + targetUid)
    );
    const actor = actorDoc.data(), target = targetDoc.data();
    const admin = actor?.role === 'admin';
    const chair = isCouncilChair(actor);
    if (actorDeleted.exists || targetDeleted.exists || !target ||
        !['resident', 'student_council'].includes(target.role)) {
      throw new HttpsError('permission-denied', 'Этот аккаунт недоступен для назначения.');
    }

    const transferring = chair && position === 'chair' && targetUid !== uid && transferChair === true;
    if (!admin && ((position === 'chair' && !transferring) || target.council_position === 'chair')) {
      throw new HttpsError('permission-denied', 'Для смены председателя подтвердите передачу полномочий.');
    }

    if (!admin && !chair) {
      const appoint = position === 'member' && target.role === 'resident' && sector === actor?.council_sector;
      const remove = position === 'resident' && target.role === 'student_council' &&
        target.council_sector === actor?.council_sector && target.council_position === 'member';
      if (!leadsCouncilSector(actor) || !(appoint || remove)) {
        throw new HttpsError('permission-denied', 'Можно менять только обычных участников своего сектора.');
      }
    }

    if ((admin || chair) && ['head', 'chair', 'floor_steward'].includes(position)) {
      // Serialize appointments so concurrent requests share the same seat limits.
      await tx.get(lock);
      const assigned = await tx.get(users.where('council_position', '==', position));
      const others = assigned.docs.filter(record => record.id !== targetUid && record.get('role') === 'student_council');
      if (position === 'head' && others.some(record => record.get('council_sector') === sector)) {
        throw new HttpsError('failed-precondition', 'В секторе уже есть глава. Сначала измените его назначение.');
      }
      if (position === 'chair' && others.some(record => !transferring || record.id !== uid)) {
        throw new HttpsError('failed-precondition', 'Председатель уже назначен.');
      }
      if (position === 'floor_steward' && others.length >= 5) {
        throw new HttpsError('failed-precondition', 'Все пять мест старост уже заняты.');
      }
      tx.set(lock, {updated_at: FieldValue.serverTimestamp()});
    }

    const role = position === 'resident' ? 'resident' : 'student_council';
    const assignment = {
      role, council_position: ['resident', 'unassigned'].includes(position) ? null : position,
      council_sector: sector, council_floors: [...new Set(floors)].sort((a,b) => a-b)
    };
    const changes = {...assignment, updated_at: FieldValue.serverTimestamp()};
    if (role !== target.role) {
      for (const permission of councilPermissions) changes[permission] = false;
    }
    if (role === 'resident') changes.resident_badge = '';
    if (transferring) {
      tx.update(actorDoc.ref, {
        council_position: null, council_sector: null, council_floors: [],
        ...Object.fromEntries(councilPermissions.map(permission => [permission, false])),
        updated_at: FieldValue.serverTimestamp()
      });
    }
    tx.update(targetRef, changes);
    return {assignment, transferred: transferring};
  });
});

function stewardFloors(profile) {
  const floors = profile?.council_floors;
  return Array.isArray(floors)
    ? [...new Set(floors.filter(floor => Number.isInteger(floor) && floor >= 2 && floor <= 16))]
    : [];
}

function canVerifyOnFloor(actor, resident) {
  const room = String(resident?.room || '');
  const match = room.match(/^([2-9]|1[0-6])\.[1-5]\.[1-4]$/);
  return !!match && resident.role !== 'admin' && stewardFloors(actor).includes(Number(match[1]));
}

exports.listFloorVerifications = onCall(async request => {
  const uid = laundryActor(request);
  return db.runTransaction(async tx => {
    const users = db.collection('users');
    const [actor, deleted] = await tx.getAll(users.doc(uid), db.doc('deleted_users/' + uid));
    if (deleted.exists || !isFloorSteward(actor.data())) {
      throw new HttpsError('permission-denied', 'Список доступен старостам этажей.');
    }
    const floors = stewardFloors(actor.data());
    const results = await Promise.all(floors.map(floor => {
      const prefix = floor + '.';
      return tx.get(users.orderBy('room').startAt(prefix).endAt(prefix + '\uf8ff')
        .select('name', 'room', 'group', 'role', 'account_verified'));
    }));
    const pending = results.flatMap(result => result.docs).filter(record =>
      record.id !== uid && record.get('account_verified') !== true && canVerifyOnFloor(actor.data(), record.data()));
    const markers = pending.length
      ? await tx.getAll(...pending.map(record => db.doc('deleted_users/' + record.id)))
      : [];
    return {people: pending.flatMap((record, index) => markers[index].exists ? [] : [{
      id: record.id, name: record.get('name') || '', room: record.get('room'), group: record.get('group') || ''
    }])};
  }, {readOnly: true});
});

exports.verifyResidentOnFloor = onCall(async request => {
  const uid = laundryActor(request);
  const {targetUid, verified} = request.data || {};
  if (typeof targetUid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(targetUid) ||
      targetUid === uid || typeof verified !== 'boolean') {
    throw new HttpsError('invalid-argument', 'Проверьте выбранный аккаунт.');
  }
  return db.runTransaction(async tx => {
    const targetRef = db.doc('users/' + targetUid);
    const [actor, resident, actorDeleted, targetDeleted] = await tx.getAll(
      db.doc('users/' + uid), targetRef, db.doc('deleted_users/' + uid), db.doc('deleted_users/' + targetUid)
    );
    if (actorDeleted.exists || targetDeleted.exists || !resident.exists ||
        !isFloorSteward(actor.data()) || !canVerifyOnFloor(actor.data(), resident.data())) {
      throw new HttpsError('permission-denied', 'Можно подтверждать аккаунты только на закреплённых этажах.');
    }
    tx.update(targetRef, {account_verified: verified, updated_at: FieldValue.serverTimestamp()});
    tx.set(db.doc('brs_profiles/' + targetUid), {
      name: resident.get('name') || '', room: resident.get('room'), account_verified: verified
    });
    return {verified};
  });
});

exports.campusEvents = require('./events')({db, authenticate: laundryActor, hasAdminAccess, leadsCouncilSector});
