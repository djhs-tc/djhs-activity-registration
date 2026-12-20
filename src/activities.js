import { HttpError, taipeiToUtcIso, nowIso } from './http.js';

const ACTIVITY_COLUMNS = 'id, title, speaker, venue, audience, description, starts_at, ends_at, opens_at, deadline_at, priority_quota, lottery_quota, status, lottery_at, kind, max_students_per_class, organizer_name, cancelled_at, cancel_reason, fee, min_participants, max_participants, overflow_mode, fill_mode, login_required, draw_at, section_size, max_sections, waitlist, pay_due, pay_info, allowed_grades';
const ACTIVE = "status != 'cancelled'";
// 班級代碼：年級 7–9 + 班號 01–30，例如 701、815。
export const CLASS_CODE = /^[789](0[1-9]|[12]\d|30)$/;
const ACCOMPANY = ['yes', 'no'];
const GENDER = { '男': 'M', '女': 'F', M: 'M', F: 'F', m: 'M', f: 'F' };
// 意願調查的有效學生數：未取消的報名中、未標記不參加的學生
// 活動目前的有效學生數（未取消的報名、未標記不參加）
const ACTIVE_STUDENTS = alias => `(SELECT COUNT(*) FROM registration_students s JOIN registrations r ON r.id = s.registration_id WHERE r.activity_id = ${alias}.id AND r.status != 'cancelled' AND s.status = 'active')`;
const studentCount = (alias, extra = '') => `(SELECT COUNT(*) FROM registration_students s JOIN registrations r ON r.id = s.registration_id
  WHERE r.activity_id = ${alias}.id AND r.status != 'cancelled' AND s.status = 'active'${extra})`;
const STUDENT_COUNTS = alias => `${studentCount(alias)} AS student_count, ${studentCount(alias, " AND s.gender = 'M'")} AS male_count, ${studentCount(alias, " AND s.gender = 'F'")} AS female_count, ${studentCount(alias, " AND s.draw_result = 'selected'")} AS selected_students`;

// ---------- 公開（不含學生個資，只有總數） ----------
export async function listPublicActivities(db, now = nowIso()) {
  const { results } = await db.prepare(
    `SELECT ${ACTIVITY_COLUMNS}, (SELECT COUNT(*) FROM registrations r WHERE r.activity_id = a.id AND r.${ACTIVE} AND (a.kind != 'survey' OR EXISTS (SELECT 1 FROM registration_students s WHERE s.registration_id = r.id AND s.status = 'active'))) AS registered_count, ${STUDENT_COUNTS('a')}
     FROM activities a WHERE status IN ('open','closed','drawn') AND ends_at > ?1 ORDER BY starts_at ASC LIMIT 50`
  ).bind(now).all();
  return results || [];
}

// ---------- 教師報名 ----------
export function validateRegistration(body) {
  const activityId = String(body.activity_id || '');
  const classCode = String(body.class_code || '').trim();
  const teacherName = String(body.teacher_name || '').trim();
  const accompany = String(body.accompany || '');
  const notes = String(body.notes || '').trim();
  if (!activityId) throw new HttpError(400, '缺少活動');
  if (!CLASS_CODE.test(classCode)) throw new HttpError(400, '班級格式錯誤，請輸入如 701、815 的三位數班級');
  if (!teacherName || teacherName.length > 30) throw new HttpError(400, '請填寫導師姓名（30 字以內）');
  if (!ACCOMPANY.includes(accompany)) throw new HttpError(400, '請選擇是否隨班');
  if (notes.length > 200) throw new HttpError(400, '備註請在 200 字以內');
  return { activityId, classCode, teacherName, accompany, notes, students: validateStudents(body.students) };
}

// 學生名單：[{seat_no, name, gender: 'M'|'F'|'男'|'女'}]；座號不可重複。
export function validateStudents(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > 60) throw new HttpError(400, '學生名單格式錯誤（最多 60 人）');
  const seen = new Set();
  return list.map((s, i) => {
    const seat = Number(s && s.seat_no);
    const name = String((s && s.name) || '').trim();
    const gender = GENDER[String((s && s.gender) || '').trim()];
    const row = `第 ${i + 1} 位學生`;
    if (!Number.isInteger(seat) || seat < 1 || seat > 60) throw new HttpError(400, `${row}的座號須為 1–60`);
    if (seen.has(seat)) throw new HttpError(400, `座號 ${seat} 重複`);
    seen.add(seat);
    if (!name || name.length > 20) throw new HttpError(400, `${row}（座號 ${seat}）請填寫姓名（20 字以內）`);
    if (!gender) throw new HttpError(400, `${row}（座號 ${seat}）性別請填「男」或「女」`);
    return { seat_no: seat, name, gender };
  });
}

// 單一 INSERT…SELECT 敘述在 D1（SQLite）內為原子操作，且 D1 對同一資料庫的寫入是序列化的：
// 是否落在前 N 班（priority）由寫入當下的有效報名數決定，不會因同時送出而超額。
// 意願調查（survey）沒有名額：狀態一律為 pending（畫面顯示「已登記」），學生名單在同一交易寫入。
// 學生填寫（fill_mode = student）：一人一筆；同帳號、同班同座號不可重複；每班人數上限以該班已報名學生數計算。
// 這些檢查都放在同一個 INSERT…SELECT 的條件中，與名額檢查一樣不會因同時送出而失效。
// 座號是否已被占用：未取消的報名中只要有此座號（含已標記不參加者），就不能再由其他人報名同一座號
const SEAT_TAKEN = alias => `(SELECT COUNT(*) FROM registration_students s5 JOIN registrations r5 ON r5.id = s5.registration_id
  WHERE r5.activity_id = ${alias}.id AND r5.class_code = ?2 AND r5.status != 'cancelled' AND s5.seat_no = ?11)`;
const CLASS_STUDENTS = (alias, extra = '') => `(SELECT COUNT(*) FROM registration_students s3 JOIN registrations r4 ON r4.id = s3.registration_id
  WHERE r4.activity_id = ${alias}.id AND r4.class_code = ?2 AND r4.status != 'cancelled' AND s3.status = 'active'${extra})`;

export async function register(db, user, input, now = nowIso(), opts = {}) {
  const verified = opts.verified === 0 ? 0 : 1;
  input = { ...input, students: input.students || [] };
  const activity = await db.prepare('SELECT kind, fill_mode, max_students_per_class, max_participants, overflow_mode, waitlist, allowed_grades FROM activities WHERE id = ?1').bind(input.activityId).first();
  if (activity && activity.allowed_grades && !activity.allowed_grades.includes(input.classCode[0])) {
    throw new HttpError(403, `此活動僅開放${gradeNames(activity.allowed_grades)}報名`);
  }
  const studentFill = Boolean(activity && activity.kind === 'survey' && activity.fill_mode === 'student');
  if (activity && activity.kind === 'survey') {
    if (!input.students.length) throw new HttpError(400, studentFill ? '請填寫座號、姓名與性別' : '請填寫參加學生名單');
    if (studentFill && input.students.length !== 1) throw new HttpError(400, '此營隊由學生個人填寫，一次只能報名一人');
    if (!studentFill && activity.max_students_per_class && input.students.length > activity.max_students_per_class) {
      throw new HttpError(400, `每班最多 ${activity.max_students_per_class} 人`);
    }
  } else if (input.students.length) {
    throw new HttpError(400, '此活動不需填寫學生名單');
  }
  // 學生填寫時，填寫人姓名即學生姓名
  if (studentFill) input = { ...input, teacherName: input.students[0].name, accompany: 'no' };
  const submitter = studentFill ? 'student' : 'teacher';
  const seat = studentFill ? input.students[0].seat_no : 0;
  const id = crypto.randomUUID();
  let results;
  try {
    results = await db.batch([
      db.prepare(
        `INSERT INTO registrations (id, activity_id, class_code, teacher_name, teacher_email, accompany, notes, status, submitted_at, submitter, verified, cancel_hash, supplement_at)
         SELECT ?1, a.id, ?2, ?3, ?4, ?5, ?6,
                CASE WHEN a.kind = 'survey' THEN 'pending'
                     WHEN a.lottery_at IS NOT NULL THEN 'selected'
                     WHEN (SELECT COUNT(*) FROM registrations r WHERE r.activity_id = a.id AND r.${ACTIVE}) < a.priority_quota
                     THEN 'priority' ELSE 'lottery_pool' END,
                ?7, ?10, ?12, ?13, CASE WHEN a.kind != 'survey' AND a.lottery_at IS NOT NULL THEN ?7 END
         FROM activities a
         WHERE a.id = ?8 AND a.status = 'open' AND a.opens_at <= ?7 AND a.deadline_at > ?7
           AND (?12 = 1 OR (a.login_required = 0 AND a.fill_mode = 'student'))
           -- 補報名：抽籤後重新開放的講座，錄取班數未滿總名額才收件
           AND (a.kind = 'survey' OR a.lottery_at IS NULL OR (SELECT COUNT(*) FROM registrations r6 WHERE r6.activity_id = a.id AND r6.status IN ('priority','selected')) < a.priority_quota + a.lottery_quota)
           AND (a.kind != 'survey' OR a.max_participants = 0 OR a.overflow_mode = 'lottery' OR a.waitlist = 1 OR ${ACTIVE_STUDENTS('a')} + ?9 <= a.max_participants)
           AND (?10 = 'teacher' OR (
             a.fill_mode = 'student'
             AND NOT EXISTS (SELECT 1 FROM registrations r2 WHERE r2.activity_id = a.id AND r2.teacher_email = ?4 AND r2.status != 'cancelled' AND r2.submitter = 'student')
             AND ${SEAT_TAKEN('a')} = 0
             AND (a.max_students_per_class IS NULL OR ${CLASS_STUDENTS('a')} < a.max_students_per_class)))`
      ).bind(id, input.classCode, input.teacherName, user.email, input.accompany, input.notes, now, input.activityId, input.students.length, submitter, seat, verified, opts.cancelHash || null),
      db.prepare(
        `INSERT INTO registration_students (registration_id, seat_no, name, gender)
         SELECT ?1, json_extract(j.value, '$.seat_no'), json_extract(j.value, '$.name'), json_extract(j.value, '$.gender')
         FROM json_each(?2) j WHERE EXISTS (SELECT 1 FROM registrations WHERE id = ?1)`
      ).bind(id, JSON.stringify(input.students)),
      db.prepare(
        `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
         SELECT ?1, 'register', activity_id, json_object('registration_id', id, 'class_code', class_code, 'status', status, 'student_count', ?3)
         FROM registrations WHERE id = ?2`
      ).bind(user.email, id, input.students.length)
    ]);
  } catch (e) {
    if (/UNIQUE/i.test(String(e && e.message))) throw new HttpError(409, `${input.classCode} 班已經報名過此活動`);
    throw e;
  }
  if (!results[0].meta.changes) {
    const a = await db.prepare('SELECT status, opens_at, deadline_at, kind, lottery_at FROM activities WHERE id = ?1').bind(input.activityId).first();
    if (!a || a.status === 'draft' || a.status === 'archived') throw new HttpError(404, '找不到此活動');
    if (now < a.opens_at) throw new HttpError(409, '尚未開放報名');
    if (a.kind !== 'survey' && a.lottery_at && a.status === 'open' && now < a.deadline_at) throw new HttpError(409, '補報名名額已滿，已停止收件');
    if (studentFill && a.status === 'open' && now < a.deadline_at) {
      const mine = await db.prepare(`SELECT class_code FROM registrations WHERE activity_id = ?1 AND teacher_email = ?2 AND status != 'cancelled' AND submitter = 'student'`).bind(input.activityId, user.email).first();
      if (mine) throw new HttpError(409, verified ? `您已經報名過此營隊（${mine.class_code} 班）。如需更改，請先到「我的報名」取消後再重新報名。` : `這個 Email 已經報名過此營隊（${mine.class_code} 班）。如需更改，請先取消後再重新報名。`);
      const { taken, inClass } = await db.prepare(
        `SELECT ${SEAT_TAKEN('a')} AS taken, ${CLASS_STUDENTS('a')} AS inClass FROM activities a WHERE a.id = ?1`
      ).bind(input.activityId, input.classCode, ...Array(8).fill(null), seat).first();
      if (taken) throw new HttpError(409, `${input.classCode} 班 ${seat} 號已經有人報名。如果不是您本人，請洽導師或承辦人。`);
      if (activity.max_students_per_class && inClass >= activity.max_students_per_class) throw new HttpError(409, `${input.classCode} 班報名人數已達上限 ${activity.max_students_per_class} 人`);
    }
    if (a.status === 'open' && now < a.deadline_at && activity && activity.kind === 'survey' && activity.max_participants && activity.overflow_mode === 'close' && !activity.waitlist) {
      const { n } = await db.prepare(`SELECT ${ACTIVE_STUDENTS('a')} AS n FROM activities a WHERE a.id = ?1`).bind(input.activityId).first();
      const left = Math.max(0, activity.max_participants - n);
      throw new HttpError(409, left ? `名額不足：目前剩 ${left} 人，您登記了 ${input.students.length} 人，請減少人數後再送出` : '名額已滿，報名已截止');
    }
    throw new HttpError(409, '報名已截止');
  }
  return db.prepare('SELECT id, activity_id, class_code, status, submitted_at FROM registrations WHERE id = ?1').bind(id).first();
}

const WAITLIST_NO = `(SELECT CASE WHEN a9.waitlist = 1 AND a9.max_participants > 0 AND s.status = 'active' AND r.status != 'cancelled'
  THEN MAX(0, (SELECT COUNT(*) FROM registration_students s9 JOIN registrations r9 ON r9.id = s9.registration_id
    WHERE r9.activity_id = r.activity_id AND r9.status != 'cancelled' AND s9.status = 'active'
      AND (r9.submitted_at < r.submitted_at OR (r9.submitted_at = r.submitted_at AND s9.id <= s.id))) - a9.max_participants)
  ELSE 0 END FROM activities a9 WHERE a9.id = r.activity_id)`;
const STUDENT_COLUMNS = 's.id, s.registration_id, s.seat_no, s.name, s.gender, s.status, s.withdrawn_at, s.withdrawn_by, s.paid, s.paid_at, s.paid_by, s.draw_result, s.draw_rank, s.backfilled_at, s.refunded, s.refunded_at, s.refunded_by, ' + WAITLIST_NO + ' AS waitlist_no';

export async function listMyRegistrations(db, email) {
  const { results } = await db.prepare(
    `SELECT r.id, r.activity_id, r.class_code, r.teacher_name, r.accompany, r.notes, r.status, r.submitted_at, r.draw_rank,
            a.title, a.starts_at, a.ends_at, a.venue, a.deadline_at, a.lottery_at, a.kind, a.cancelled_at, a.cancel_reason, a.fill_mode, r.submitter, r.backfilled_at, r.supplement_at, a.waitlist, a.max_participants
     FROM registrations r JOIN activities a ON a.id = r.activity_id
     WHERE r.teacher_email = ?1 ORDER BY r.submitted_at DESC`
  ).bind(email).all();
  const { results: students } = await db.prepare(
    `SELECT ${STUDENT_COLUMNS} FROM registration_students s JOIN registrations r ON r.id = s.registration_id
     WHERE r.teacher_email = ?1 ORDER BY s.seat_no`
  ).bind(email).all();
  return attachStudents(results || [], students || []);
}

// ---------- 繳費單／通知單（管理員與承辦人；免費營隊印通知單） ----------
export async function listOrganizedActivities(db, email) {
  const { results } = await db.prepare(
    `SELECT ${ACTIVITY_COLUMNS}, organizer_email, ${STUDENT_COUNTS('a')} FROM activities a WHERE organizer_email = ?1 AND status != 'draft' ORDER BY starts_at`
  ).bind(String(email || '').toLowerCase()).all();
  return results || [];
}

export async function paymentSlips(db, user, activityId) {
  const a = await getActivity(db, activityId);
  if (!a) throw new HttpError(404, '找不到此活動');
  if (!user.isAdmin && a.organizer_email !== String(user.email || '').toLowerCase()) throw new HttpError(403, '只有管理員或此活動的承辦人可以列印繳費單或通知單');
  if (a.kind !== 'survey') throw new HttpError(409, '講座不提供繳費單或通知單');
  const lottery = a.overflow_mode === 'lottery' && Number(a.max_participants) > 0;
  if (lottery && !a.lottery_at) throw new HttpError(409, '此營隊尚未抽籤，抽籤後才能列印' + (Number(a.fee) ? '繳費單' : '通知單'));
  const { results } = await db.prepare(
    `SELECT r.class_code, s.seat_no, s.name, s.paid, s.refunded, ${WAITLIST_NO} AS waitlist_no, s.draw_result
     FROM registration_students s JOIN registrations r ON r.id = s.registration_id
     WHERE r.activity_id = ?1 AND r.status != 'cancelled' AND s.status = 'active' ORDER BY r.class_code, s.seat_no`
  ).bind(activityId).all();
  const students = (results || []).filter(x => !x.waitlist_no && (!lottery || x.draw_result === 'selected'))
    .map(x => ({ class_code: x.class_code, seat_no: x.seat_no, name: x.name, paid: Boolean(x.paid && !x.refunded) }));
  return {
    activity: { id: a.id, title: a.title, starts_at: a.starts_at, ends_at: a.ends_at, venue: a.venue, fee: Number(a.fee),
      pay_due: a.pay_due || '', pay_info: a.pay_info || '', organizer_name: a.organizer_name },
    students
  };
}

function attachStudents(regs, students) {
  const by = new Map(regs.map(r => [r.id, Object.assign(r, { students: [] })]));
  for (const s of students) by.get(s.registration_id)?.students.push(s);
  return regs;
}

// ---------- 免登入自由報名（學生自填 Email 留存，不驗證） ----------
const OPEN_EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

export async function openRegister(db, body, now = nowIso()) {
  if (String(body.website || '')) throw new HttpError(400, '資料格式錯誤'); // 隱藏欄位：真人不會填
  const email = String(body.email || '').trim().toLowerCase();
  if (!OPEN_EMAIL.test(email) || email.length > 100) throw new HttpError(400, '請填寫正確的 Email');
  const activityId = String(body.activity_id || '');
  const activity = await db.prepare('SELECT kind, fill_mode, login_required FROM activities WHERE id = ?1').bind(activityId).first();
  if (!activity || activity.kind !== 'survey' || activity.fill_mode !== 'student' || Number(activity.login_required) !== 0) throw new HttpError(404, '此活動不開放免登入報名');
  const classCode = String(body.class_code || '').trim();
  if (!CLASS_CODE.test(classCode)) throw new HttpError(400, '班級格式錯誤，請輸入如 701、815 的三位數班級');
  const notes = String(body.notes || '').trim();
  if (notes.length > 200) throw new HttpError(400, '備註請在 200 字以內');
  const students = validateStudents([{ seat_no: body.seat_no, name: body.name, gender: body.gender }]);
  const registration = await register(db, { email }, { activityId, classCode, teacherName: students[0].name, accompany: 'no', notes, students }, now,
    { verified: 0 });
  return { registration };
}

// 免登入報名的取消：輸入報名時的 Email＋班級＋座號，報名截止前有效（知道這三項的人都能取消，屬便利性取捨）
export async function openCancel(db, body, now = nowIso()) {
  const email = String(body.email || '').trim().toLowerCase();
  const classCode = String(body.class_code || '').trim();
  const seat = Number(body.seat_no);
  if (!email || !CLASS_CODE.test(classCode) || !Number.isInteger(seat)) throw new HttpError(400, '請輸入報名時的 Email、班級與座號');
  const match = `activity_id = ?1 AND teacher_email = ?2 AND class_code = ?3 AND verified = 0
    AND EXISTS (SELECT 1 FROM registration_students s WHERE s.registration_id = registrations.id AND s.seat_no = ?4)`;
  const [res] = await db.batch([
    db.prepare(
      `UPDATE registrations SET status = 'cancelled'
       WHERE ${match} AND status != 'cancelled'
         AND EXISTS (SELECT 1 FROM activities a WHERE a.id = ?1 AND a.status = 'open' AND a.deadline_at > ?5 AND a.cancelled_at IS NULL)`
    ).bind(String(body.activity_id || ''), email, classCode, seat, now),
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
       SELECT ?2, 'registration_cancel', activity_id, json_object('registration_id', id, 'class_code', class_code, 'reason', 'self (email)')
       FROM registrations WHERE ${match} AND status = 'cancelled' AND changes() = 1`
    ).bind(String(body.activity_id || ''), email, classCode, seat)
  ]);
  if (!res.meta.changes) throw new HttpError(409, '取消失敗：找不到符合的報名（請確認 Email、班級、座號），或報名已截止');
}

// 免登入報名的結果查詢：Email、班級、座號三項都符合才回傳，只回傳本人的狀態（姓名遮罩），不含其他人的資料。
export async function openLookup(db, body) {
  const email = String(body.email || '').trim().toLowerCase();
  const classCode = String(body.class_code || '').trim();
  const seat = Number(body.seat_no);
  if (!email || !CLASS_CODE.test(classCode) || !Number.isInteger(seat)) throw new HttpError(400, '請輸入報名時的 Email、班級與座號');
  const row = await db.prepare(
    `SELECT r.status AS reg_status, r.submitted_at, ${WAITLIST_NO} AS waitlist_no, s.name, s.status, s.draw_result, s.backfilled_at, s.paid, s.refunded,
            a.status AS activity_status, a.lottery_at, a.draw_at, a.fee, a.cancelled_at, a.cancel_reason, a.overflow_mode, a.max_participants
     FROM registrations r JOIN registration_students s ON s.registration_id = r.id JOIN activities a ON a.id = r.activity_id
     WHERE r.activity_id = ?1 AND r.teacher_email = ?2 AND r.class_code = ?3 AND s.seat_no = ?4 AND r.verified = 0 AND a.status != 'draft'
     ORDER BY (r.status = 'cancelled'), r.submitted_at DESC LIMIT 1`
  ).bind(String(body.activity_id || ''), email, classCode, seat).first();
  if (!row) throw new HttpError(404, '查無符合的報名，請確認 Email、班級與座號是否與報名時相同');
  const lottery = row.overflow_mode === 'lottery' && Number(row.max_participants) > 0;
  let result;
  if (row.cancelled_at) result = 'activity_cancelled';
  else if (row.reg_status === 'cancelled') result = 'cancelled';
  else if (row.status === 'withdrawn') result = 'withdrawn';
  else if (row.waitlist_no > 0) result = 'waitlisted';
  else if (lottery && !row.lottery_at) result = 'waiting_draw';
  else if (lottery && row.draw_result === 'selected') result = row.backfilled_at ? 'selected_backfill' : 'selected';
  else if (lottery && row.draw_result === 'not_selected') result = 'not_selected';
  else result = 'registered';
  const name = [...String(row.name || '')];
  const masked = name.length <= 1 ? name.join('') : name.length === 2 ? name[0] + '○' : name[0] + '○'.repeat(name.length - 2) + name[name.length - 1];
  return {
    result, name: masked, submitted_at: row.submitted_at, cancel_reason: row.cancelled_at ? row.cancel_reason : '',
    fee: Number(row.fee) || 0, paid: Boolean(row.paid && !row.refunded), refunded: Boolean(row.refunded), draw_at: result === 'waiting_draw' ? row.draw_at : null, waitlist_no: row.waitlist_no || 0
  };
}

// 學生填寫的報名：本人在報名截止前可自行取消（取消後可重新報名）；截止後請洽承辦人。
export async function selfCancelRegistration(db, user, registrationId, now = nowIso()) {
  const [res] = await db.batch([
    db.prepare(
      `UPDATE registrations SET status = 'cancelled'
       WHERE id = ?1 AND teacher_email = ?2 AND submitter = 'student' AND status != 'cancelled'
         AND EXISTS (SELECT 1 FROM activities a WHERE a.id = registrations.activity_id AND a.status = 'open' AND a.deadline_at > ?3 AND a.cancelled_at IS NULL)`
    ).bind(registrationId, user.email, now),
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
       SELECT ?1, 'registration_cancel', activity_id, json_object('registration_id', id, 'class_code', class_code, 'reason', 'self') FROM registrations WHERE id = ?2 AND changes() = 1`
    ).bind(user.email, registrationId)
  ]);
  if (!res.meta.changes) throw new HttpError(409, '無法取消：報名已截止、已取消，或不是您本人的報名');
}

// 標記學生「不參加」：送出報名的導師在報名截止前可操作；管理員隨時可操作。不能新增學生。
export async function withdrawStudent(db, actor, registrationId, studentId, now = nowIso()) {
  const [res] = await db.batch([
    db.prepare(
      `UPDATE registration_students SET status = 'withdrawn', withdrawn_at = ?3, withdrawn_by = ?4
       WHERE id = ?2 AND registration_id = ?1 AND status = 'active' AND EXISTS (
         SELECT 1 FROM registrations r JOIN activities a ON a.id = r.activity_id
         WHERE r.id = ?1 AND r.status != 'cancelled' AND a.kind = 'survey' AND a.status != 'archived'
           AND (?5 = 1 OR (r.teacher_email = ?4 AND a.deadline_at > ?3)))`
    ).bind(registrationId, Number(studentId), now, actor.email, actor.isAdmin ? 1 : 0),
    studentAudit(db, actor.email, 'student_withdraw', registrationId, studentId)
  ]);
  if (!res.meta.changes) throw new HttpError(409, '無法變更：學生已標記不參加、報名已截止，或沒有權限');
}

// 恢復參加用：此報名所屬活動（以 ?1 = registration_id 查詢）與該活動目前參加中的學生數
const ACT = col => `(SELECT a.${col} FROM registrations r JOIN activities a ON a.id = r.activity_id WHERE r.id = ?1)`;
const ACTIVE_IN = extra => `(SELECT COUNT(*) FROM registration_students s2 JOIN registrations r2 ON r2.id = s2.registration_id
  WHERE r2.activity_id = (SELECT activity_id FROM registrations WHERE id = ?1) AND r2.status != 'cancelled' AND s2.status = 'active' ${extra})`;
export async function restoreStudent(db, admin, registrationId, studentId) {
  const [res] = await db.batch([
    db.prepare(
      `UPDATE registration_students SET status = 'active', withdrawn_at = NULL, withdrawn_by = NULL,
         -- 抽籤前就標記不參加、抽籤後才恢復者：沒有參加抽籤，排到候補名單最後
         draw_result = CASE WHEN draw_result IS NULL AND ${ACT('lottery_at')} IS NOT NULL THEN 'not_selected' ELSE draw_result END,
         draw_rank = CASE WHEN draw_result IS NULL AND ${ACT('lottery_at')} IS NOT NULL
           THEN (SELECT COALESCE(MAX(s4.draw_rank), 0) + 1 FROM registration_students s4 JOIN registrations r4 ON r4.id = s4.registration_id WHERE r4.activity_id = ${ACT('id')})
           ELSE draw_rank END
       WHERE id = ?2 AND registration_id = ?1 AND status = 'withdrawn'
         -- 抽籤錄取後退出、名額已由他人遞補者，恢復會超過上限
         AND (draw_result IS NOT 'selected' OR ${ACT('max_participants')} > ${ACTIVE_IN('AND s2.draw_result = \'selected\'')})
         -- 額滿即截止的營隊：已額滿時不能恢復
         AND NOT (${ACT('overflow_mode')} = 'close' AND ${ACT('max_participants')} > 0 AND ${ACTIVE_IN('')} >= ${ACT('max_participants')})`
    ).bind(registrationId, Number(studentId)),
    studentAudit(db, admin.email, 'student_restore', registrationId, studentId)
  ]);
  if (!res.meta.changes) throw new HttpError(409, '無法恢復：此學生目前不是「不參加」狀態，或名額已滿／原錄取名額已由他人遞補');
}

export async function setStudentPaid(db, admin, registrationId, studentId, paid, now = nowIso()) {
  const [res] = await db.batch([
    db.prepare(
      `UPDATE registration_students SET paid = ?3, paid_at = CASE WHEN ?3 = 1 THEN ?4 END, paid_by = CASE WHEN ?3 = 1 THEN ?5 END
       WHERE id = ?2 AND registration_id = ?1 AND paid != ?3 AND (?3 = 1 OR refunded = 0)`
    ).bind(registrationId, Number(studentId), paid ? 1 : 0, now, admin.email),
    studentAudit(db, admin.email, paid ? 'student_paid' : 'student_unpaid', registrationId, studentId)
  ]);
  if (!res.meta.changes) throw new HttpError(409, '繳費狀態未變更（已退費者請先取消退費登記）');
}

// 退費登記：只限已繳費、且不參加／未錄取／整班取消／活動取消的學生；取消退費登記則不限。
export async function setStudentRefunded(db, admin, registrationId, studentId, refunded, now = nowIso()) {
  const [res] = await db.batch([
    db.prepare(
      `UPDATE registration_students SET refunded = ?3, refunded_at = CASE WHEN ?3 = 1 THEN ?4 END, refunded_by = CASE WHEN ?3 = 1 THEN ?5 END
       WHERE id = ?2 AND registration_id = ?1 AND refunded != ?3 AND paid = 1
         AND (?3 = 0 OR status = 'withdrawn' OR draw_result = 'not_selected' OR EXISTS (
           SELECT 1 FROM registrations r JOIN activities a ON a.id = r.activity_id
           WHERE r.id = ?1 AND (r.status = 'cancelled' OR a.cancelled_at IS NOT NULL)))`
    ).bind(registrationId, Number(studentId), refunded ? 1 : 0, now, admin.email),
    studentAudit(db, admin.email, refunded ? 'student_refunded' : 'student_unrefunded', registrationId, studentId)
  ]);
  if (!res.meta.changes) throw new HttpError(409, '無法變更：只有已繳費且不參加、未錄取或已取消的學生可以登記退費');
}

function studentAudit(db, actor, action, registrationId, studentId) {
  return db.prepare(
    `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
     SELECT ?1, ?2, r.activity_id, json_object('registration_id', r.id, 'class_code', r.class_code, 'student_id', s.id, 'seat_no', s.seat_no, 'name', s.name)
     FROM registration_students s JOIN registrations r ON r.id = s.registration_id
     WHERE s.id = ?4 AND r.id = ?3 AND changes() = 1`
  ).bind(actor, action, registrationId, Number(studentId));
}

// ---------- 管理：活動 ----------
export function validateActivity(body) {
  const text = (k, max, required) => {
    const v = String(body[k] ?? '').trim();
    if (required && !v) throw new HttpError(400, `請填寫${LABELS[k]}`);
    if (v.length > max) throw new HttpError(400, `${LABELS[k]}請在 ${max} 字以內`);
    return v;
  };
  const time = (k) => {
    const v = taipeiToUtcIso(body[k + '_date'], body[k + '_time']);
    if (!v) throw new HttpError(400, `${LABELS[k]}的日期或時間格式錯誤`);
    return v;
  };
  const quota = (k) => {
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < 0 || n > 100) throw new HttpError(400, `${LABELS[k]}須為 0–100 的整數`);
    return n;
  };
  const kind = body.kind === undefined ? 'lecture' : String(body.kind);
  if (!['lecture', 'survey'].includes(kind)) throw new HttpError(400, '活動類型錯誤');
  const survey = kind === 'survey';
  let maxStudents = null;
  if (survey) {
    maxStudents = Number(body.max_students_per_class);
    if (!Number.isInteger(maxStudents) || maxStudents < 1 || maxStudents > 60) throw new HttpError(400, '每班人數上限須為 1–60 的整數');
  }
  const intIn = (k, lo, hi) => {
    const n = Number(body[k] ?? 0);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new HttpError(400, `${LABELS[k]}須為 ${lo}–${hi} 的整數`);
    return n;
  };
  const a = {
    title: text('title', 100, true), speaker: text('speaker', 100), venue: text('venue', 100),
    audience: text('audience', 100), description: text('description', 2000),
    starts_at: time('starts'), ends_at: time('ends'), opens_at: time('opens'), deadline_at: time('deadline'),
    // 意願調查沒有名額與抽籤
    priority_quota: survey ? 0 : quota('priority_quota'), lottery_quota: survey ? 0 : quota('lottery_quota'),
    kind, max_students_per_class: maxStudents,
    fee: survey ? intIn('fee', 0, 100000) : 0, min_participants: survey ? intIn('min_participants', 0, 2000) : 0,
    max_participants: survey ? intIn('max_participants', 0, 2000) : 0,
    // 營隊開班：每班人數上限（0 = 不分班）與最多開幾班（0 = 不限）；兩者都有值時，人數上限 = 兩者相乘
    section_size: survey ? intIn('section_size', 0, 200) : 0, max_sections: survey ? intIn('max_sections', 0, 20) : 0,
    overflow_mode: survey && body.overflow_mode === 'lottery' ? 'lottery' : 'close',
    // 額滿改候補：超過人數上限仍收件，依報名先後排候補；有人取消或不參加時自動遞補（以 overflow_mode = close 加此旗標表示）
    waitlist: survey && body.overflow_mode === 'waitlist' ? 1 : 0,
    fill_mode: survey && ['student', 'open'].includes(body.fill_mode) ? 'student' : 'teacher',
    login_required: survey && body.fill_mode === 'open' ? 0 : 1,
    organizer_name: text('organizer_name', 30, true), organizer_email: organizerEmail(body.organizer_email),
    // 繳費單用：繳費期限（YYYY-MM-DD，臺灣日期，可空白）與繳費方式說明
    pay_due: survey ? payDue(body.pay_due) : '', pay_info: survey ? text('pay_info', 200) : '',
    allowed_grades: body.allowed_grades === undefined ? '' : normalizeGrades(body.allowed_grades)
  };
  if (a.ends_at <= a.starts_at) throw new HttpError(400, '活動結束時間必須晚於開始時間');
  if (a.deadline_at <= a.opens_at) throw new HttpError(400, '報名截止時間必須晚於開放報名時間');
  if (a.deadline_at > a.starts_at) throw new HttpError(400, '報名截止時間不可晚於活動開始時間');
  if (a.section_size && a.max_sections) a.max_participants = a.section_size * a.max_sections;
  if (survey && a.overflow_mode === 'lottery' && !a.max_participants) throw new HttpError(400, '選擇「超過名額改抽籤」時，請填寫人數上限（全校合計）或「每班人數＋最多開幾班」；不限人數則請選「額滿即截止」');
  if (a.waitlist && !a.max_participants) throw new HttpError(400, '選擇「額滿改候補」時，請填寫人數上限（全校合計）或「每班人數＋最多開幾班」');
  if (a.max_participants && a.min_participants > a.max_participants) throw new HttpError(400, '最低開班人數不可大於人數上限');
  if (survey && body.overflow_mode !== undefined && !['close', 'lottery', 'waitlist'].includes(body.overflow_mode)) throw new HttpError(400, '額滿處理方式錯誤');
  // 抽籤方式：manual 由管理員按「執行抽籤」；auto 於 draw_at 由排程自動抽籤（只適用需要抽籤的活動）
  if (body.draw_mode !== undefined && !['manual', 'auto'].includes(body.draw_mode)) throw new HttpError(400, '抽籤方式錯誤');
  const needsDraw = !survey || a.overflow_mode === 'lottery';
  a.draw_at = needsDraw && body.draw_mode === 'auto' ? time('draw') : null;
  if (a.draw_at && a.draw_at < a.deadline_at) throw new HttpError(400, '自動抽籤時間不可早於報名截止時間');
  if (a.draw_at && a.draw_at > a.starts_at) throw new HttpError(400, '自動抽籤時間不可晚於活動開始時間');
  return a;
}
// 開放年級：'' = 不限；否則為年級數字組成的字串，例如 '89'
function normalizeGrades(v) {
  const list = Array.isArray(v) ? v.join('') : String(v ?? '');
  if (/[^789]/.test(list)) throw new HttpError(400, '開放年級只能是七、八、九年級');
  if (!list) throw new HttpError(400, '請至少選擇一個開放年級');
  const uniq = [...new Set(list)].sort().join('');
  return uniq === '789' ? '' : uniq;
}
const GRADE_NAME = { 7: '七', 8: '八', 9: '九' };
const gradeNames = g => [...g].map(x => GRADE_NAME[x]).join('、') + '年級';
function payDue(v) {
  const d = String(v || '').trim();
  if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new HttpError(400, '繳費期限的日期格式錯誤');
  return d;
}
function organizerEmail(v) {
  const email = String(v || '').trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email) || email.length > 100) throw new HttpError(400, '請填寫正確的承辦人信箱');
  return email;
}
const LABELS = {
  title: '活動名稱', speaker: '講師', venue: '地點', audience: '參加對象', description: '活動說明',
  starts: '活動開始', ends: '活動結束', opens: '開放報名', deadline: '報名截止',
  priority_quota: '優先錄取名額', lottery_quota: '抽籤名額', organizer_name: '承辦人姓名', fee: '費用', draw: '自動抽籤', pay_info: '繳費方式說明', min_participants: '最低開班人數', max_participants: '人數上限'
};

export async function createActivity(db, admin, a) {
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare(
      `INSERT INTO activities (id, title, speaker, venue, audience, description, starts_at, ends_at, opens_at, deadline_at, priority_quota, lottery_quota, status, created_by, kind, max_students_per_class, organizer_name, organizer_email, fee, min_participants, max_participants, overflow_mode, fill_mode, login_required, draw_at, section_size, max_sections, waitlist, pay_due, pay_info, allowed_grades)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'draft', ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30)`
    ).bind(id, a.title, a.speaker, a.venue, a.audience, a.description, a.starts_at, a.ends_at, a.opens_at, a.deadline_at, a.priority_quota, a.lottery_quota, admin.email, a.kind, a.max_students_per_class, a.organizer_name, a.organizer_email, a.fee, a.min_participants, a.max_participants, a.overflow_mode, a.fill_mode, a.login_required, a.draw_at, a.section_size, a.max_sections, a.waitlist, a.pay_due, a.pay_info, a.allowed_grades),
    audit(db, admin.email, 'activity_create', id, a)
  ]);
  return getActivity(db, id);
}

// 抽籤前隨時可修改（含開放後）；抽籤後時間與名額已用於公布結果，不可再改。
// 修改後依報名順序重新計算優先錄取（名額調整會影響哪些班級是 priority）。
// base：編輯畫面開啟時的活動內容。若期間已被他人（或其他分頁）修改，拒絕儲存，避免舊表單覆蓋新資料。
// 直接呼叫時可省略（undefined）；API 一律傳入，缺少時視為過期表單。
// 承辦人可自行修改的欄位（限自己承辦、非草稿的活動）；名額、報名時間、填寫方式等報名規則只有管理員能改。
// 費用與成團門檻只適用營隊；抽籤後兩者鎖定（沿用 LOCKED_AFTER_DRAW）。
export const ORGANIZER_FIELDS = ['venue', 'description', 'starts_at', 'ends_at', 'fee', 'pay_due', 'pay_info', 'min_participants'];
const ORGANIZER_INPUTS = ['venue', 'description', 'starts_date', 'starts_time', 'ends_date', 'ends_time', 'fee', 'pay_due', 'pay_info', 'min_participants'];

// 把資料庫中的活動轉回 validateActivity 吃的表單格式（時間拆成臺灣日期＋時間）
function activityToForm(r) {
  const tp = iso => { const d = new Date(Date.parse(iso) + 8 * 3600e3).toISOString(); return [d.slice(0, 10), d.slice(11, 16)]; };
  const body = { ...r };
  for (const k of ['starts', 'ends', 'opens', 'deadline', 'draw']) {
    if (r[k + '_at']) [body[k + '_date'], body[k + '_time']] = tp(r[k + '_at']);
  }
  body.overflow_mode = Number(r.waitlist) ? 'waitlist' : r.overflow_mode;
  body.fill_mode = r.fill_mode === 'student' && Number(r.login_required) === 0 ? 'open' : r.fill_mode;
  body.draw_mode = r.draw_at ? 'auto' : 'manual';
  body.allowed_grades = r.allowed_grades || '789';
  return body;
}

export async function organizerUpdateActivity(db, user, id, body) {
  const before = await getActivity(db, id);
  if (!before || before.status === 'draft') throw new HttpError(404, '找不到此活動');
  if (before.organizer_email !== String(user.email || '').toLowerCase()) throw new HttpError(403, '只有此活動的承辦人可以修改');
  // 以目前內容為底，只套用承辦人可改的欄位，再用與管理員相同的檢查驗證
  const merged = activityToForm(before);
  for (const k of ORGANIZER_INPUTS) if (body[k] !== undefined) merged[k] = body[k];
  const a = validateActivity(merged);
  const other = Object.keys(pick(before)).filter(k => !ORGANIZER_FIELDS.includes(k) && String(a[k] ?? '') !== String(before[k] ?? ''));
  if (other.length) throw new HttpError(409, '此活動有其他設定需要管理員調整後才能修改，請洽教學組');
  return updateActivity(db, user, id, a, body.base ?? null, { by: 'organizer' });
}

export async function updateActivity(db, admin, id, a, base, { by = 'admin' } = {}) {
  const before = await getActivity(db, id);
  if (!before) throw new HttpError(404, '找不到此活動');
  if (base !== undefined) {
    const changed = !base || typeof base !== 'object' || Object.keys(pick(before)).some(k => String(before[k] ?? '') !== String(base[k] ?? ''));
    if (changed) throw new HttpError(409, '此活動在您開啟編輯畫面後已被修改（可能是其他管理員或其他分頁）。請重新整理頁面後再編輯，以免覆蓋最新資料。');
  }
  if (before.cancelled_at) throw new HttpError(409, '已取消的活動不可修改');
  if (before.status === 'archived') throw new HttpError(409, '已封存的活動不可修改');
  // 抽籤後只能改活動資訊；名額、報名時間與填寫方式已用於公布結果（補報名的截止時間與年級請到「抽籤作業」設定）
  if (before.lottery_at) {
    const changed = LOCKED_AFTER_DRAW.filter(k => String(a[k] ?? '') !== String(before[k] ?? ''));
    if (changed.length) throw new HttpError(409, '抽籤後不可修改名額、報名時間與填寫方式；可修改名稱、講師、地點、參加對象、說明、活動時間、承辦人與繳費說明');
  }
  // 活動類型建立後不可變更（講座與意願調查的報名資料結構不同）
  if (a.kind !== before.kind) throw new HttpError(409, '活動類型建立後不可變更');
  if ((a.fill_mode !== before.fill_mode || Number(a.login_required) !== Number(before.login_required)) && (await db.prepare('SELECT 1 AS x FROM registrations WHERE activity_id = ?1 LIMIT 1').bind(id).first())) {
    throw new HttpError(409, '已有報名資料，不能切換填寫方式（導師填寫／學生填寫）');
  }
  const [res] = await db.batch([
    db.prepare(
      `UPDATE activities SET title=?2, speaker=?3, venue=?4, audience=?5, description=?6, starts_at=?7, ends_at=?8, opens_at=?9, deadline_at=?10, priority_quota=?11, lottery_quota=?12, max_students_per_class=?13, organizer_name=?14, organizer_email=?15, fee=?16, min_participants=?17, max_participants=?18, overflow_mode=?19, fill_mode=?20, login_required=?21, draw_at=?22, section_size=?23, max_sections=?24, waitlist=?25, pay_due=?26, pay_info=?27, allowed_grades=?28
       WHERE id = ?1 AND status IN ('draft','open','closed','drawn') AND lottery_at IS ?29`
    ).bind(id, a.title, a.speaker, a.venue, a.audience, a.description, a.starts_at, a.ends_at, a.opens_at, a.deadline_at, a.priority_quota, a.lottery_quota, a.max_students_per_class, a.organizer_name, a.organizer_email, a.fee, a.min_participants, a.max_participants, a.overflow_mode, a.fill_mode, a.login_required, a.draw_at, a.section_size, a.max_sections, a.waitlist, a.pay_due, a.pay_info, a.allowed_grades, before.lottery_at),
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json) SELECT ?1, 'activity_update', ?2, ?3 WHERE changes() = 1`
    ).bind(admin.email, id, JSON.stringify({ before: pick(before), after: a, by })),
    ...recomputePriority(db, id, admin.email, 'activity_update')
  ]);
  if (!res.meta.changes) throw new HttpError(409, '活動狀態已變更，請重新整理後再修改');
  return getActivity(db, id);
}
const LOCKED_AFTER_DRAW = ['opens_at', 'deadline_at', 'priority_quota', 'lottery_quota', 'max_students_per_class', 'fee', 'min_participants', 'max_participants', 'section_size', 'max_sections', 'overflow_mode', 'waitlist', 'fill_mode', 'login_required', 'draw_at', 'allowed_grades'];
const pick = r => Object.fromEntries(['title', 'speaker', 'venue', 'audience', 'description', 'starts_at', 'ends_at', 'opens_at', 'deadline_at', 'priority_quota', 'lottery_quota', 'kind', 'max_students_per_class', 'organizer_name', 'organizer_email', 'fee', 'min_participants', 'max_participants', 'overflow_mode', 'fill_mode', 'login_required', 'draw_at', 'section_size', 'max_sections', 'waitlist', 'pay_due', 'pay_info', 'allowed_grades'].map(k => [k, r[k]]));

// 抽籤前的單一規則：有效報名（priority + lottery_pool）依送出時間排序，前 N 班為 priority，其餘為 lottery_pool。
// 回傳兩個敘述，放進同一個 batch（交易）：先記錄將變動的班級，再更新狀態。
const RANKED = `SELECT r.id, r.class_code, r.status,
    CASE WHEN ROW_NUMBER() OVER (ORDER BY r.submitted_at, r.rowid) <= a.priority_quota THEN 'priority' ELSE 'lottery_pool' END AS new_status
  FROM registrations r JOIN activities a ON a.id = r.activity_id
  WHERE r.activity_id = ?1 AND a.lottery_at IS NULL AND r.status IN ('priority','lottery_pool')`;
function recomputePriority(db, activityId, actor, reason) {
  return [
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
       SELECT ?2, 'priority_recompute', ?1, json_object('reason', ?3, 'changes', json(ch)) FROM (
         SELECT json_group_array(json_object('class_code', class_code, 'from', status, 'to', new_status)) AS ch, COUNT(*) AS n
         FROM (${RANKED}) WHERE status != new_status
       ) WHERE n > 0`
    ).bind(activityId, actor, reason),
    db.prepare(
      `UPDATE registrations SET status = x.new_status FROM (${RANKED}) AS x
       WHERE registrations.id = x.id AND registrations.status != x.new_status`
    ).bind(activityId)
  ];
}

const TRANSITIONS = { draft: ['open', 'archived'], open: ['closed'], closed: ['open', 'archived'], drawn: ['archived'], archived: [] };

export async function setActivityStatus(db, admin, id, next) {
  const current = await getActivity(db, id);
  if (!current) throw new HttpError(404, '找不到此活動');
  if (current.cancelled_at && next === 'open') throw new HttpError(409, '已取消的活動不可重新開放');
  if (!(TRANSITIONS[current.status] || []).includes(next)) throw new HttpError(409, `無法從「${current.status}」改為「${next}」`);
  const [res] = await db.batch([
    db.prepare('UPDATE activities SET status = ?3 WHERE id = ?1 AND status = ?2').bind(id, current.status, next),
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
       SELECT ?1, 'activity_status', ?2, ?3 WHERE changes() = 1`
    ).bind(admin.email, id, JSON.stringify({ from: current.status, to: next }))
  ]);
  if (!res.meta.changes) throw new HttpError(409, '活動狀態已被變更，請重新整理');
  return getActivity(db, id);
}

// 臨時取消：保留所有報名資料，停止報名（開放中改為關閉），公開顯示取消原因。不可復原。
export async function cancelActivity(db, admin, id, rawReason, now = nowIso()) {
  const reason = String(rawReason || '').trim();
  if (!reason || reason.length > 200) throw new HttpError(400, '請填寫取消原因（200 字以內），會公開顯示給導師');
  const current = await getActivity(db, id);
  if (!current) throw new HttpError(404, '找不到此活動');
  if (current.cancelled_at) throw new HttpError(409, '此活動已經取消');
  if (current.status === 'archived') throw new HttpError(409, '已封存的活動不需取消');
  const [res] = await db.batch([
    db.prepare(
      `UPDATE activities SET cancelled_at = ?2, cancel_reason = ?3, status = CASE WHEN status = 'open' THEN 'closed' ELSE status END
       WHERE id = ?1 AND cancelled_at IS NULL AND status != 'archived'`
    ).bind(id, now, reason),
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
       SELECT ?1, 'activity_cancel', ?2, json_object('reason', ?3, 'status_before', ?4,
         'registrations', (SELECT COUNT(*) FROM registrations WHERE activity_id = ?2 AND status != 'cancelled')) WHERE changes() = 1`
    ).bind(admin.email, id, reason, current.status)
  ]);
  if (!res.meta.changes) throw new HttpError(409, '活動狀態已變更，請重新整理');
  return getActivity(db, id);
}

// 刪除：只限從未有任何報名（含已取消的報名）的活動，例如建錯或測試用。刪除前把活動內容存入稽核紀錄。
export async function deleteActivity(db, admin, id) {
  const current = await getActivity(db, id);
  if (!current) throw new HttpError(404, '找不到此活動');
  const noRegs = 'NOT EXISTS (SELECT 1 FROM registrations WHERE activity_id = ?1)';
  const [, res] = await db.batch([
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
       SELECT ?2, 'activity_delete', id, json_object('title', title, 'status', status, 'kind', kind, 'starts_at', starts_at, 'opens_at', opens_at,
         'deadline_at', deadline_at, 'created_by', created_by, 'created_at', created_at)
       FROM activities WHERE id = ?1 AND ${noRegs}`
    ).bind(id, admin.email),
    db.prepare(`DELETE FROM activities WHERE id = ?1 AND ${noRegs}`).bind(id)
  ]);
  if (!res.meta.changes) throw new HttpError(409, '此活動已有報名紀錄，不能刪除。請改用「取消活動」，以保留報名資料。');
}

export function getActivity(db, id) {
  return db.prepare(`SELECT ${ACTIVITY_COLUMNS}, organizer_email, created_by, created_at FROM activities WHERE id = ?1`).bind(id).first();
}

export async function listAdminActivities(db) {
  const { results } = await db.prepare(
    `SELECT ${ACTIVITY_COLUMNS}, organizer_email, created_by, created_at,
       (SELECT COUNT(*) FROM registrations r WHERE r.activity_id = a.id AND r.status = 'priority') AS priority_count,
       (SELECT COUNT(*) FROM registrations r WHERE r.activity_id = a.id AND r.status = 'lottery_pool') AS pool_count,
       (SELECT COUNT(*) FROM registrations r WHERE r.activity_id = a.id AND r.status = 'selected') AS selected_count,
       (SELECT COUNT(*) FROM registrations r WHERE r.activity_id = a.id AND r.status = 'not_selected') AS not_selected_count,
       (SELECT COUNT(*) FROM registrations r WHERE r.activity_id = a.id AND r.status = 'cancelled') AS cancelled_count,
       (SELECT COUNT(*) FROM registrations r WHERE r.activity_id = a.id AND r.status = 'pending' AND EXISTS (SELECT 1 FROM registration_students s WHERE s.registration_id = r.id AND s.status = 'active')) AS registered_count,
       (SELECT COUNT(*) FROM registrations r WHERE r.activity_id = a.id) AS total_registrations,
       ${STUDENT_COUNTS('a')}
     FROM activities a ORDER BY starts_at DESC`
  ).all();
  return results || [];
}

export async function listRegistrations(db, activityId) {
  const { results } = await db.prepare(
    `SELECT id, class_code, teacher_name, teacher_email, accompany, notes, status, submitted_at, draw_rank, submitter, verified, backfilled_at, supplement_at
     FROM registrations WHERE activity_id = ?1 ORDER BY submitted_at ASC, rowid ASC`
  ).bind(activityId).all();
  const { results: students } = await db.prepare(
    `SELECT ${STUDENT_COLUMNS} FROM registration_students s JOIN registrations r ON r.id = s.registration_id
     WHERE r.activity_id = ?1 ORDER BY s.seat_no`
  ).bind(activityId).all();
  return attachStudents(results || [], students || []);
}

// 抽籤前取消：抽籤候選中最早報名者自動遞補為優先錄取；被取消的班級可重新報名（排在最後）。
// 抽籤後取消：不重新計算，名額異動由管理員人工處理。
export async function cancelRegistration(db, admin, activityId, registrationId, reason) {
  // 稽核紀錄先寫（記下取消前的狀態 from，恢復報名時用），再更新；兩者在同一交易內。
  const [, res] = await db.batch([
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
       SELECT ?1, 'registration_cancel', activity_id, json_object('registration_id', id, 'class_code', class_code, 'reason', ?3, 'from', status)
       FROM registrations WHERE id = ?2 AND activity_id = ?4 AND status != 'cancelled'`
    ).bind(admin.email, registrationId, String(reason || '').slice(0, 200), activityId),
    db.prepare(`UPDATE registrations SET status = 'cancelled' WHERE id = ?1 AND activity_id = ?2 AND status != 'cancelled'`).bind(registrationId, activityId),
    ...recomputePriority(db, activityId, admin.email, 'registration_cancel')
  ]);
  if (!res.meta.changes) throw new HttpError(404, '找不到此報名或已取消');
}

// ---------- 恢復已取消的報名（管理員，用於誤按取消） ----------
// 恢復後保留原本的送出時間，所以會回到原本的順序。規則：
// - 講座抽籤前：回到抽籤候選，再依送出時間重算優先名額（可能讓較晚報名的班從優先錄取改回抽籤候選，會記錄在稽核紀錄）。
// - 講座抽籤後：依取消前的狀態恢復；原本占名額（優先錄取／抽籤錄取）的，要還有空出的名額才能恢復。
//   抽籤前就取消的（沒有參加抽籤），抽籤後不能恢復，請改用補報名。
// - 營隊：「額滿即截止」恢復後不可超過上限；「額滿改候補」可以恢復，但若會把目前正取的人擠成候補，
//   先回傳 409（needs_confirm 與名單），管理員確認（confirm: true）後才恢復，並把被擠成候補的人記在稽核紀錄；
//   已抽籤的營隊，原本錄取的學生要有空出的名額，抽籤前就取消的學生排到未錄取名單最後。
// - 學生填寫：同一 Email、同班同座號已有其他有效報名（例如已重新報名）時不能恢復；每班人數上限照算。
// 所有名額與重複檢查都在同一個 UPDATE 敘述內，避免同時操作造成超額。
const RESTORE_CHECKS = {
  // 講座名額：要占名額的狀態，需優先＋抽籤名額大於目前錄取班數
  lectureSeat: `(?3 NOT IN ('priority','selected') OR (SELECT priority_quota + lottery_quota FROM activities WHERE id = ?2)
    > (SELECT COUNT(*) FROM registrations r2 WHERE r2.activity_id = ?2 AND r2.status IN ('priority','selected')))`,
  surveyCap: `NOT EXISTS (SELECT 1 FROM activities a WHERE a.id = ?2 AND a.kind = 'survey' AND a.max_participants > 0 AND a.overflow_mode != 'lottery' AND a.waitlist = 0
    AND (SELECT COUNT(*) FROM registration_students s JOIN registrations r ON r.id = s.registration_id WHERE r.activity_id = ?2 AND r.status != 'cancelled' AND s.status = 'active')
      + (SELECT COUNT(*) FROM registration_students WHERE registration_id = ?1 AND status = 'active') > a.max_participants)`,
  surveyDrawn: `NOT EXISTS (SELECT 1 FROM activities a WHERE a.id = ?2 AND a.kind = 'survey' AND a.overflow_mode = 'lottery' AND a.lottery_at IS NOT NULL
    AND (SELECT COUNT(*) FROM registration_students s JOIN registrations r ON r.id = s.registration_id WHERE r.activity_id = ?2 AND r.status != 'cancelled' AND s.status = 'active' AND s.draw_result = 'selected')
      + (SELECT COUNT(*) FROM registration_students WHERE registration_id = ?1 AND status = 'active' AND draw_result = 'selected') > a.max_participants)`,
  sameEmail: `NOT EXISTS (SELECT 1 FROM registrations me JOIN registrations o ON o.activity_id = me.activity_id AND o.teacher_email = me.teacher_email
    WHERE me.id = ?1 AND me.submitter = 'student' AND o.id != me.id AND o.submitter = 'student' AND o.status != 'cancelled')`,
  seatTaken: `NOT EXISTS (SELECT 1 FROM registrations me JOIN registration_students ms ON ms.registration_id = me.id
    JOIN registrations o ON o.activity_id = me.activity_id AND o.class_code = me.class_code AND o.id != me.id AND o.status != 'cancelled'
    JOIN registration_students os ON os.registration_id = o.id AND os.seat_no = ms.seat_no
    WHERE me.id = ?1 AND me.submitter = 'student')`,
  classLimit: `NOT EXISTS (SELECT 1 FROM registrations me JOIN activities a ON a.id = me.activity_id
    WHERE me.id = ?1 AND me.submitter = 'student' AND a.max_students_per_class IS NOT NULL
      AND (SELECT COUNT(*) FROM registration_students s JOIN registrations r ON r.id = s.registration_id
           WHERE r.activity_id = me.activity_id AND r.class_code = me.class_code AND r.status != 'cancelled' AND s.status = 'active')
        + (SELECT COUNT(*) FROM registration_students WHERE registration_id = ?1 AND status = 'active') > a.max_students_per_class)`
};
const RESTORE_MESSAGES = {
  lectureSeat: '名額已滿（空出的名額可能已由其他班遞補），無法恢復',
  surveyCap: '名額已滿，恢復後會超過人數上限，無法恢復',
  surveyDrawn: '錄取名額已滿（空出的名額可能已由其他學生遞補），無法恢復',
  sameEmail: '這個 Email 已經有另一筆有效報名（可能已重新報名），無法恢復',
  seatTaken: '同班同座號已經有另一筆有效報名（可能已重新報名），無法恢復',
  classLimit: '這個班的報名人數已達上限，無法恢復'
};

// 候補制營隊：恢復這筆報名後，哪些目前正取的學生會變成候補（依送出時間、同時間依學生 id 排序，與 WAITLIST_NO 相同）
async function displacedByRestore(db, a, registrationId) {
  if (a.kind !== 'survey' || !a.waitlist || !(a.max_participants > 0) || a.overflow_mode === 'lottery') return [];
  const { results } = await db.prepare(
    `SELECT s.id, r.submitted_at, r.class_code, s.seat_no, s.name, (r.id = ?2) AS mine
     FROM registration_students s JOIN registrations r ON r.id = s.registration_id
     WHERE r.activity_id = ?1 AND s.status = 'active' AND (r.status != 'cancelled' OR r.id = ?2)
     ORDER BY r.submitted_at, s.id`
  ).bind(a.id, registrationId).all();
  const all = results || [];
  const before = new Set(all.filter(x => !x.mine).slice(0, a.max_participants).map(x => x.id));
  const after = new Set(all.slice(0, a.max_participants).map(x => x.id));
  return all.filter(x => before.has(x.id) && !after.has(x.id)).map(x => ({ class_code: x.class_code, seat_no: x.seat_no, name: x.name }));
}

export async function restoreRegistration(db, admin, activityId, registrationId, { confirm = false } = {}) {
  const a = await getActivity(db, activityId);
  if (!a) throw new HttpError(404, '找不到此活動');
  if (a.cancelled_at) throw new HttpError(409, '活動已取消，不能恢復報名');
  if (a.status === 'archived') throw new HttpError(409, '活動已封存，不能恢復報名');
  const r = await db.prepare(
    'SELECT id, class_code, status, draw_rank, backfilled_at, supplement_at FROM registrations WHERE id = ?1 AND activity_id = ?2'
  ).bind(registrationId, activityId).first();
  if (!r) throw new HttpError(404, '找不到此報名');
  if (r.status !== 'cancelled') throw new HttpError(409, '這筆報名沒有被取消，不需要恢復');

  let target;
  if (a.kind === 'survey') target = 'pending';
  else if (!a.lottery_at) target = 'lottery_pool';
  else {
    const log = await db.prepare(
      `SELECT json_extract(details_json, '$.from') AS from_status FROM audit_logs
       WHERE action = 'registration_cancel' AND activity_id = ?1 AND json_extract(details_json, '$.registration_id') = ?2 ORDER BY id DESC LIMIT 1`
    ).bind(activityId, registrationId).first();
    let from = log && log.from_status;
    // 舊的取消紀錄沒有記下取消前的狀態：由抽籤結果推回
    if (!from) {
      if (r.supplement_at || r.backfilled_at) from = 'selected';
      else if (r.draw_rank) from = r.draw_rank <= a.lottery_quota ? 'selected' : 'not_selected';
    }
    if (from === 'lottery_pool') throw new HttpError(409, '這筆報名在抽籤前就已取消，沒有參加抽籤，抽籤後不能恢復。如有空出的名額，可改用「補報名」');
    if (!['priority', 'selected', 'not_selected'].includes(from)) throw new HttpError(409, '查不到這筆報名取消前的狀態，無法自動恢復');
    target = from;
  }
  const displaced = await displacedByRestore(db, a, registrationId);
  if (displaced.length && !confirm) {
    throw new HttpError(409, `恢復後，下列目前正取的學生會改為候補：${displaced.map(d => `${d.class_code} 班 ${d.seat_no} 號 ${d.name}`).join('、')}`, { needs_confirm: true, displaced });
  }

  const checks = Object.keys(RESTORE_CHECKS);
  let results;
  try {
    results = await db.batch([
      db.prepare(
        `UPDATE registrations SET status = ?3
         WHERE id = ?1 AND activity_id = ?2 AND status = 'cancelled'
           AND EXISTS (SELECT 1 FROM activities a WHERE a.id = ?2 AND a.cancelled_at IS NULL AND a.status != 'archived' AND a.lottery_at IS ?4)
           AND ${checks.map(k => RESTORE_CHECKS[k]).join(' AND ')}`
      ).bind(registrationId, activityId, target, a.lottery_at || null),
      db.prepare(
        `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
         SELECT ?1, 'registration_restore', activity_id, json_object('registration_id', id, 'class_code', class_code, 'to', status, 'to_waitlist', json(?3))
         FROM registrations WHERE id = ?2 AND changes() = 1`
      ).bind(admin.email, registrationId, JSON.stringify(displaced.map(d => `${d.class_code}-${d.seat_no}`))),
      // 已抽籤的營隊：抽籤前就取消的學生沒有參加抽籤，排到未錄取名單最後（與「恢復參加」相同）
      db.prepare(
        `UPDATE registration_students SET draw_result = 'not_selected', draw_rank = x.rk
         FROM (SELECT s.id, (SELECT COALESCE(MAX(s4.draw_rank), 0) FROM registration_students s4 JOIN registrations r4 ON r4.id = s4.registration_id WHERE r4.activity_id = ?2)
                 + ROW_NUMBER() OVER (ORDER BY s.seat_no, s.id) AS rk
               FROM registration_students s WHERE s.registration_id = ?1 AND s.draw_result IS NULL) AS x
         WHERE registration_students.id = x.id AND EXISTS (
           SELECT 1 FROM registrations r JOIN activities a ON a.id = r.activity_id
           WHERE r.id = ?1 AND r.status != 'cancelled' AND a.kind = 'survey' AND a.overflow_mode = 'lottery' AND a.lottery_at IS NOT NULL)`
      ).bind(registrationId, activityId),
      ...(a.kind !== 'survey' && !a.lottery_at ? recomputePriority(db, activityId, admin.email, 'registration_restore') : [])
    ]);
  } catch (e) {
    if (/UNIQUE/i.test(String(e && e.message))) throw new HttpError(409, `${r.class_code} 班已經有另一筆有效報名（可能已重新報名），無法恢復。如要恢復這一筆，請先取消另一筆。`);
    throw e;
  }
  if (!results[0].meta.changes) {
    const row = await db.prepare(`SELECT ${checks.map(k => `(${RESTORE_CHECKS[k]}) AS ${k}`).join(', ')}`)
      .bind(registrationId, activityId, target).first();
    const failed = checks.find(k => row && !row[k]);
    throw new HttpError(409, failed ? RESTORE_MESSAGES[failed] : '報名或活動狀態已變更，請重新整理後再試');
  }
  return db.prepare('SELECT id, class_code, status FROM registrations WHERE id = ?1').bind(registrationId).first();
}

// ---------- 自動抽籤（Cron Trigger 每 5 分鐘呼叫） ----------
// 到了 draw_at、報名已截止、尚未抽籤且未取消的活動，以「system:scheduled」身分執行與手動相同的抽籤（只會成功一次）。
export const SCHEDULER = { email: 'system:scheduled' };
export async function runScheduledDraws(db, now = nowIso()) {
  const { results } = await db.prepare(
    `SELECT id FROM activities WHERE draw_at IS NOT NULL AND draw_at <= ?1 AND deadline_at <= ?1
       AND lottery_at IS NULL AND cancelled_at IS NULL AND status IN ('open','closed')`
  ).bind(now).all();
  const out = [];
  for (const { id } of results || []) {
    try { await drawLottery(db, SCHEDULER, id, now); out.push({ id, ok: true }); }
    catch (e) { out.push({ id, ok: false, error: e.message }); console.error('scheduled draw failed', id, e.message); }
  }
  return out;
}

// ---------- 抽籤 ----------
// 可稽核的抽籤：產生 32 bytes 隨機種子，每位候選者的排序鍵 = HMAC-SHA256(種子, 報名 id)，依鍵值由小到大取前 N 名。
// 種子、候選名單與結果都寫入 audit_logs，任何人可用相同種子重算驗證結果。
export async function drawLottery(db, admin, activityId, now = nowIso(), seedBytes = crypto.getRandomValues(new Uint8Array(32))) {
  const activity = await getActivity(db, activityId);
  if (!activity) throw new HttpError(404, '找不到此活動');
  if (activity.kind === 'survey') return drawSurveyLottery(db, admin, activity, now, seedBytes);
  if (activity.cancelled_at) throw new HttpError(409, '活動已取消，不能抽籤');
  if (activity.lottery_at) throw new HttpError(409, '此活動已經抽過籤，不可重複抽籤');
  if (!['open', 'closed'].includes(activity.status)) throw new HttpError(409, '活動狀態不允許抽籤');
  // 報名截止時間已到，或管理員已提前「關閉報名」，即可抽籤（抽籤後狀態為已抽籤，不能再重新開放）
  if (now < activity.deadline_at && activity.status !== 'closed') throw new HttpError(409, '報名尚未截止，不能抽籤（如要提前抽籤，請先在活動管理按「關閉報名」）');

  const { results: pool } = await db.prepare(
    `SELECT id, class_code FROM registrations WHERE activity_id = ?1 AND status = 'lottery_pool' ORDER BY id`
  ).bind(activityId).all();
  const seedHex = toHex(seedBytes);
  const ranked = await rankPool(seedBytes, pool || []);
  const winners = new Set(ranked.slice(0, activity.lottery_quota).map(r => r.id));

  // 以 lottery_at = 本次時間戳作為鎖：只有第一個成功設定的請求，其後續 UPDATE 條件才會成立。
  const guard = `(SELECT lottery_at FROM activities WHERE id = ?2) = ?3`;
  const stmts = [
    db.prepare(`UPDATE activities SET lottery_at = ?2, status = 'drawn' WHERE id = ?1 AND lottery_at IS NULL AND status IN ('open','closed') AND (deadline_at <= ?2 OR status = 'closed')`)
      .bind(activityId, now),
    ...ranked.map((r, i) => db.prepare(
      `UPDATE registrations SET status = ?4, draw_rank = ?5 WHERE id = ?1 AND status = 'lottery_pool' AND ${guard}`
    ).bind(r.id, activityId, now, winners.has(r.id) ? 'selected' : 'not_selected', i + 1)),
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json) SELECT ?1, 'lottery_draw', ?2, ?4 WHERE ${guard}`
    ).bind(admin.email, activityId, now, JSON.stringify({
      algorithm: 'HMAC-SHA256(seed, registration_id) ascending', seed: seedHex, quota: activity.lottery_quota,
      pool: ranked.map(r => ({ id: r.id, class_code: r.class_code, key: r.key })),
      selected: ranked.filter(r => winners.has(r.id)).map(r => r.class_code)
    }))
  ];
  const results = await db.batch(stmts);
  if (!results[0].meta.changes) throw new HttpError(409, '此活動已經抽過籤，不可重複抽籤');
  return { seed: seedHex, drawn_at: now, pool_size: ranked.length, selected: ranked.filter(r => winners.has(r.id)).map(r => r.class_code) };
}

// 營隊超過名額抽籤（以學生為單位）：與講座相同的可稽核方式，排序鍵 = HMAC-SHA256(種子, 'student:' + 學生 id)。
// 有效學生（未取消報名、未標記不參加）不超過上限時，全部錄取。
async function drawSurveyLottery(db, admin, activity, now, seedBytes) {
  if (activity.overflow_mode !== 'lottery') throw new HttpError(409, '此營隊不需要抽籤（額滿處理為「額滿即截止」）');
  if (!activity.max_participants) throw new HttpError(409, '此營隊不需要抽籤：人數上限為 0（不限），不會超額。若要抽籤，請先在活動設定填寫人數上限');
  if (activity.cancelled_at) throw new HttpError(409, '活動已取消，不能抽籤');
  if (activity.lottery_at) throw new HttpError(409, '此活動已經抽過籤，不可重複抽籤');
  if (!['open', 'closed'].includes(activity.status)) throw new HttpError(409, '活動狀態不允許抽籤');
  // 報名截止時間已到，或管理員已提前「關閉報名」，即可抽籤（抽籤後狀態為已抽籤，不能再重新開放）
  if (now < activity.deadline_at && activity.status !== 'closed') throw new HttpError(409, '報名尚未截止，不能抽籤（如要提前抽籤，請先在活動管理按「關閉報名」）');

  const { results: pool } = await db.prepare(
    `SELECT s.id, r.class_code, s.seat_no FROM registration_students s JOIN registrations r ON r.id = s.registration_id
     WHERE r.activity_id = ?1 AND r.status != 'cancelled' AND s.status = 'active' ORDER BY s.id`
  ).bind(activity.id).all();
  const ranked = await rankPool(seedBytes, (pool || []).map(p => ({ ...p, id: 'student:' + p.id, student_id: p.id })));
  const quota = activity.max_participants;
  const rows = ranked.map((r, i) => ({ id: r.student_id, rank: i + 1, result: i < quota ? 'selected' : 'not_selected' }));
  const seedHex = [...new Uint8Array(seedBytes)].map(b => b.toString(16).padStart(2, '0')).join('');
  const guard = `(SELECT lottery_at FROM activities WHERE id = ?2) = ?3`;
  const results = await db.batch([
    db.prepare(`UPDATE activities SET lottery_at = ?2, status = 'drawn' WHERE id = ?1 AND lottery_at IS NULL AND status IN ('open','closed') AND (deadline_at <= ?2 OR status = 'closed') AND cancelled_at IS NULL`)
      .bind(activity.id, now),
    db.prepare(
      `UPDATE registration_students SET draw_result = json_extract(j.value, '$.result'), draw_rank = json_extract(j.value, '$.rank')
       FROM json_each(?1) j WHERE registration_students.id = json_extract(j.value, '$.id') AND ${guard}`
    ).bind(JSON.stringify(rows), activity.id, now),
    db.prepare(`INSERT INTO audit_logs (actor_email, action, activity_id, details_json) SELECT ?1, 'lottery_draw', ?2, ?4 WHERE ${guard}`)
      .bind(admin.email, activity.id, now, JSON.stringify({
        algorithm: "HMAC-SHA256(seed, 'student:' + student_id) ascending", unit: 'student', seed: seedHex, quota,
        pool: ranked.map(r => ({ id: r.student_id, class_code: r.class_code, seat_no: r.seat_no, key: r.key })),
        selected: ranked.slice(0, quota).map(r => `${r.class_code}-${r.seat_no}`)
      }))
  ]);
  if (!results[0].meta.changes) throw new HttpError(409, '此活動已經抽過籤，不可重複抽籤');
  const selected = rows.filter(r => r.result === 'selected').length;
  return { seed: seedHex, drawn_at: now, pool_size: rows.length, selected_count: selected, selected: ranked.slice(0, quota).map(r => `${r.class_code}-${r.seat_no}`) };
}

// ---------- 講座補報名（抽籤後重新開放，先到先得，額滿即停止） ----------
// 已錄取的班級不受影響、不重新抽籤；新報名直接錄取（status = selected，supplement_at 為報名時間）。
export async function openSupplement(db, admin, id, body, now = nowIso()) {
  const a = await getActivity(db, id);
  if (!a) throw new HttpError(404, '找不到此活動');
  if (a.kind === 'survey') throw new HttpError(409, '補報名只適用於講座');
  if (!a.lottery_at) throw new HttpError(409, '尚未抽籤。抽籤前請直接修改活動的報名截止時間');
  if (a.cancelled_at) throw new HttpError(409, '已取消的活動不可補報名');
  if (a.status === 'archived') throw new HttpError(409, '已封存的活動不可補報名');
  const deadline = taipeiToUtcIso(body.deadline_date, body.deadline_time);
  if (!deadline) throw new HttpError(400, '補報名截止的日期或時間格式錯誤');
  if (deadline <= now) throw new HttpError(400, '補報名截止時間必須晚於現在');
  if (deadline > a.starts_at) throw new HttpError(400, '補報名截止時間不可晚於活動開始時間');
  const grades = normalizeGrades(body.allowed_grades);
  const audience = String(body.audience ?? a.audience).trim();
  if (audience.length > 100) throw new HttpError(400, '參加對象請在 100 字以內');
  const info = await backfillStatus(db, a);
  if (info.waiting) throw new HttpError(409, `還有 ${info.waiting} 班未錄取的班級等待遞補，請先到「抽籤作業」處理或取消，再開放補報名`);
  if (!info.vacancies) throw new HttpError(409, '目前沒有空出的名額');
  const [res] = await db.batch([
    db.prepare(
      `UPDATE activities SET status = 'open', deadline_at = ?2, allowed_grades = ?3, audience = ?4
       WHERE id = ?1 AND kind != 'survey' AND lottery_at IS NOT NULL AND cancelled_at IS NULL AND status IN ('drawn','open','closed')`
    ).bind(id, deadline, grades, audience),
    db.prepare(`INSERT INTO audit_logs (actor_email, action, activity_id, details_json) SELECT ?1, 'supplement_open', ?2, ?3 WHERE changes() = 1`)
      .bind(admin.email, id, JSON.stringify({ before: { status: a.status, deadline_at: a.deadline_at, allowed_grades: a.allowed_grades, audience: a.audience }, after: { status: 'open', deadline_at: deadline, allowed_grades: grades, audience }, vacancies: info.vacancies }))
  ]);
  if (!res.meta.changes) throw new HttpError(409, '活動狀態已變更，請重新整理');
  return getActivity(db, id);
}

// ---------- 抽籤後手動遞補（依抽籤序，一次一位） ----------
// 營隊（以學生為單位）：空缺 = 人數上限 − 目前錄取且參加的學生數；候選 = 未錄取、仍參加的學生，依抽籤序。
// 講座（以班為單位）：空缺 = 優先名額 + 抽籤名額 − 目前優先錄取與抽籤錄取的班數；候選 = 未錄取的班，依抽籤序。
// 空缺檢查與更新在同一個 UPDATE 敘述內，同時按兩次也只會遞補一位。
const SURVEY_SELECTED = `(SELECT COUNT(*) FROM registration_students s2 JOIN registrations r2 ON r2.id = s2.registration_id
  WHERE r2.activity_id = ?1 AND r2.status != 'cancelled' AND s2.status = 'active' AND s2.draw_result = 'selected')`;
const LECTURE_TAKEN = `(SELECT COUNT(*) FROM registrations r2 WHERE r2.activity_id = ?1 AND r2.status IN ('priority','selected'))`;

export async function backfillNext(db, admin, activityId, now = nowIso()) {
  const a = await getActivity(db, activityId);
  if (!a) throw new HttpError(404, '找不到此活動');
  if (!a.lottery_at) throw new HttpError(409, '尚未抽籤，不需要遞補');
  if (a.cancelled_at) throw new HttpError(409, '活動已取消');
  const survey = a.kind === 'survey';
  const [res] = await db.batch(survey ? [
    db.prepare(
      `UPDATE registration_students SET draw_result = 'selected', backfilled_at = ?2
       WHERE id = (SELECT s.id FROM registration_students s JOIN registrations r ON r.id = s.registration_id
                   WHERE r.activity_id = ?1 AND r.status != 'cancelled' AND s.status = 'active' AND s.draw_result = 'not_selected'
                   ORDER BY s.draw_rank LIMIT 1)
         AND (SELECT max_participants FROM activities WHERE id = ?1) > ${SURVEY_SELECTED}`
    ).bind(activityId, now),
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
       SELECT ?2, 'lottery_backfill', ?1, json_object('student_id', s.id, 'class_code', r.class_code, 'seat_no', s.seat_no, 'name', s.name, 'draw_rank', s.draw_rank)
       FROM registration_students s JOIN registrations r ON r.id = s.registration_id
       WHERE r.activity_id = ?1 AND s.backfilled_at = ?3 AND changes() = 1`
    ).bind(activityId, admin.email, now)
  ] : [
    db.prepare(
      `UPDATE registrations SET status = 'selected', backfilled_at = ?2
       WHERE id = (SELECT id FROM registrations WHERE activity_id = ?1 AND status = 'not_selected' ORDER BY draw_rank LIMIT 1)
         AND (SELECT priority_quota + lottery_quota FROM activities WHERE id = ?1) > ${LECTURE_TAKEN}`
    ).bind(activityId, now),
    db.prepare(
      `INSERT INTO audit_logs (actor_email, action, activity_id, details_json)
       SELECT ?2, 'lottery_backfill', ?1, json_object('registration_id', id, 'class_code', class_code, 'draw_rank', draw_rank)
       FROM registrations WHERE activity_id = ?1 AND backfilled_at = ?3 AND changes() = 1`
    ).bind(activityId, admin.email, now)
  ]);
  if (!res.meta.changes) {
    const info = await backfillStatus(db, a);
    throw new HttpError(409, info.vacancies ? '已沒有可遞補的候選者' : '目前沒有空出的名額');
  }
  const promoted = survey
    ? await db.prepare(`SELECT r.class_code, s.seat_no, s.name, s.draw_rank, s.refunded FROM registration_students s JOIN registrations r ON r.id = s.registration_id WHERE r.activity_id = ?1 AND s.backfilled_at = ?2`).bind(activityId, now).first()
    : await db.prepare(`SELECT class_code, draw_rank FROM registrations WHERE activity_id = ?1 AND backfilled_at = ?2`).bind(activityId, now).first();
  return { promoted, ...(await backfillStatus(db, a)) };
}

export async function backfillStatus(db, a) {
  if (a.kind === 'survey') {
    const r = await db.prepare(`SELECT ${SURVEY_SELECTED} AS taken,
      (SELECT COUNT(*) FROM registration_students s JOIN registrations r ON r.id = s.registration_id
        WHERE r.activity_id = ?1 AND r.status != 'cancelled' AND s.status = 'active' AND s.draw_result = 'not_selected') AS waiting`).bind(a.id).first();
    return { vacancies: Math.max(0, Number(a.max_participants) - r.taken), waiting: r.waiting };
  }
  const r = await db.prepare(`SELECT ${LECTURE_TAKEN} AS taken,
    (SELECT COUNT(*) FROM registrations WHERE activity_id = ?1 AND status = 'not_selected') AS waiting`).bind(a.id).first();
  return { vacancies: Math.max(0, Number(a.priority_quota) + Number(a.lottery_quota) - r.taken), waiting: r.waiting };
}

export async function rankPool(seedBytes, pool) {
  const key = await crypto.subtle.importKey('raw', seedBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const enc = new TextEncoder();
  const keyed = await Promise.all(pool.map(async r => ({ ...r, key: toHex(await crypto.subtle.sign('HMAC', key, enc.encode(r.id))) })));
  return keyed.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
}

function toHex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function audit(db, actor, action, activityId, details) {
  return db.prepare('INSERT INTO audit_logs (actor_email, action, activity_id, details_json) VALUES (?1, ?2, ?3, ?4)')
    .bind(actor, action, activityId, JSON.stringify(details));
}

const CSV_STATUS = { priority: '優先錄取', lottery_pool: '抽籤候選', selected: '抽籤錄取', not_selected: '未錄取', cancelled: '已取消', pending: '已登記' };
const csvCell = v => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // 防止試算表公式注入
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const taipei = iso => (iso ? new Date(Date.parse(iso) + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ') : '');
const csvDoc = (head, lines) => '﻿' + [head.join(','), ...lines.map(l => l.map(csvCell).join(','))].join('\r\n') + '\r\n';

export function toCsv(rows) {
  const head = ['順序', '班級', '導師', 'Email', '隨班', '狀態', '抽籤排名', '報名時間（臺灣）', '備註'];
  return csvDoc(head, rows.map((r, i) => [i + 1, r.class_code, r.teacher_name, r.teacher_email, r.accompany === 'yes' ? '是' : '否',
    (r.supplement_at ? '補報名錄取' : r.status === 'selected' && r.backfilled_at ? '遞補錄取' : CSV_STATUS[r.status] || r.status), r.draw_rank ?? '', taipei(r.submitted_at), r.notes]));
}

// 意願調查：一位學生一列，供收費對帳。
export function needsRefund(r, s, activity = {}) {
  return Boolean(s.paid && !s.refunded && (s.status === 'withdrawn' || s.draw_result === 'not_selected' || r.status === 'cancelled' || activity.cancelled_at));
}

export function toStudentsCsv(rows, activity = {}) {
  const free = !Number(activity.fee);
  const lottery = activity.overflow_mode === 'lottery' && Number(activity.max_participants) > 0;
  const DRAW = { selected: '錄取', not_selected: '未錄取' };
  const student = activity.fill_mode === 'student';
  const head = ['班級', '座號', '姓名', '性別', '參加', ...(activity.waitlist ? ['正取／候補'] : []), ...(lottery ? ['抽籤結果', '抽籤序'] : []), '繳費', '繳費／退費登記時間（臺灣）', '報名狀態', student ? '填寫人' : '導師', 'Email', '隨班', '報名時間（臺灣）', '備註'];
  const lines = [];
  for (const r of [...rows].sort((x, y) => x.class_code.localeCompare(y.class_code))) {
    for (const s of r.students) {
      lines.push([r.class_code, s.seat_no, s.name, s.gender === 'M' ? '男' : '女', s.status === 'active' ? '參加' : '不參加',
        ...(activity.waitlist ? [s.waitlist_no ? '候補第 ' + s.waitlist_no + ' 位' : (s.status === 'active' && r.status !== 'cancelled' ? '正取' : '')] : []),
        ...(lottery ? [s.draw_result ? (s.draw_result === 'selected' && s.backfilled_at ? '錄取（遞補）' : DRAW[s.draw_result]) : '尚未抽籤', s.draw_rank ?? ''] : []),
        free ? '免費' : s.refunded ? (s.status === 'active' && r.status !== 'cancelled' && !activity.cancelled_at && (!lottery || s.draw_result === 'selected') ? '已退費（遞補錄取，需重新收費）' : '已退費') : s.paid ? (needsRefund(r, s, activity) ? '已繳（待退費）' : '已繳') : '未繳', free ? '' : taipei(s.refunded ? s.refunded_at : s.paid_at), CSV_STATUS[r.status] || r.status, r.teacher_name, r.teacher_email,
        r.accompany === 'yes' ? '是' : '否', taipei(r.submitted_at), r.notes]);
    }
  }
  return csvDoc(head, lines);
}

// ---------- 行事曆（.ics） ----------
// 三個事件：開放報名、報名截止、活動本身；各內建前 1 天與前 1 小時提醒。承辦人列為與會者。
export function scheduleEvents(a) {
  const survey = a.kind === 'survey';
  const after = survey ? '截止後請至管理後台「報名名單」統計人數、確認名單並辦理收費。' : '截止後請至管理後台「抽籤作業」執行抽籤，並通知錄取班級。';
  const min = 60e3;
  const plus = (iso, m) => new Date(Date.parse(iso) + m * min).toISOString();
  return [
    { key: 'open', title: `【開放報名】${a.title}`, start: a.opens_at, end: plus(a.opens_at, 30), details: '活動今日開放報名，請確認報名頁面運作正常並通知導師。' },
    { key: 'deadline', title: `【報名截止】${a.title}`, start: a.deadline_at, end: plus(a.deadline_at, 30), details: after },
    { key: 'event', title: a.title, start: a.starts_at, end: a.ends_at, details: [a.speaker && `講師：${a.speaker}`, a.audience && `對象：${a.audience}`].filter(Boolean).join('\n') }
  ];
}

export function toIcs(a, host, now = nowIso()) {
  const stamp = iso => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = s => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  // RFC 5545：每行最多 75 個位元組，續行以空白開頭
  const fold = line => {
    const bytes = new TextEncoder().encode(line);
    if (bytes.length <= 75) return line;
    const out = [];
    let cur = '';
    for (const ch of line) {
      if (new TextEncoder().encode(cur + ch).length > (out.length ? 74 : 75)) { out.push(cur); cur = ''; }
      cur += ch;
    }
    out.push(cur);
    return out.join('\r\n ');
  };
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//DJHS//Activity Registration//ZH-TW', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${esc(a.title)}`];
  for (const e of scheduleEvents(a)) {
    lines.push('BEGIN:VEVENT', `UID:${a.id}-${e.key}@${host}`, `DTSTAMP:${stamp(now)}`, `DTSTART:${stamp(e.start)}`, `DTEND:${stamp(e.end)}`,
      `SUMMARY:${esc(e.title)}`, `DESCRIPTION:${esc(e.details + (e.details ? '\n' : '') + `https://${host}/`)}`);
    if (a.venue && e.key === 'event') lines.push(`LOCATION:${esc(a.venue)}`);
    if (a.organizer_email) lines.push(`ATTENDEE;CN=${esc(a.organizer_name || a.organizer_email)};ROLE=REQ-PARTICIPANT:mailto:${a.organizer_email}`);
    for (const [trigger, label] of [['-P1D', '明天'], ['-PT1H', '1 小時後']]) {
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER:${trigger}`, `DESCRIPTION:${esc(label + '：' + e.title)}`, 'END:VALARM');
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
