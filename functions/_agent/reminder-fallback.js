// Deterministic reminder creation independent of the model route
// (Hark #69, second half). Live, every reminder request that landed
// on the tool-less plain route was answered «لا أملك أداة جدولة»
// even though schedules are enabled and the manual form works.
// Search got a server-side plain-route path in v80; reminders get
// the stronger version: a high-confidence explicit request
// («ذكرني غدًا الساعة 9 صباحًا بشرب الماء», "Remind me tomorrow at
// 9 am to drink water", or a consent follow-up to one) is created
// directly in KV before any model runs — no quota, no function
// calling, no double-create (deterministic clientRequestId).
// Anything less certain falls through to the agent; on the plain
// route it gets an honest clarification block, never a no-tool
// refusal. Owner identity is server-verified by the caller (bound
// session); model/body fields cannot supply it.
import {
  approvedScheduleActions, cleanTimezone, createSchedule,
  toPublicSchedule, zonedTimeToUtc, DEFAULT_TIMEZONE,
} from "../_schedules.js";

const CONSENT_RE =
  /^(?:أوافق|اوافق|موافق|نعم|ايوه|أيوه|تمام|حسناً|حسنا|yes|ok|okay|sure|go ahead|please do)\b[^.\n]{0,60}$/i;
const EXPLICIT_RE =
  /ذكّرني|ذكرني|ذكّريني|ذكريني|\bremind me\b|\bset (?:a |the )?reminder\b|اضبط (?:لي )?تذكير|أنشئ تذكير|انشئ تذكير/i;

const normalizeDigits = (s) => String(s || "")
  .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d))
  .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d));

const AR_HOUR_WORDS = {
  "الواحدة": 1, "الثانية": 2, "الثالثة": 3, "الرابعة": 4,
  "الخامسة": 5, "السادسة": 6, "السابعة": 7, "الثامنة": 8,
  "التاسعة": 9, "العاشرة": 10, "الحادية عشرة": 11,
  "الثانية عشرة": 12,
};
const WEEKDAYS = [
  [/الأحد|الاحد|\bsunday\b/i, 0], [/الاثنين|الإثنين|\bmonday\b/i, 1],
  [/الثلاثاء|\btuesday\b/i, 2], [/الأربعاء|الاربعاء|\bwednesday\b/i, 3],
  [/الخميس|\bthursday\b/i, 4], [/الجمعة|\bfriday\b/i, 5],
  [/السبت|\bsaturday\b/i, 6],
];

function localParts(nowMs, timezone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", year: "numeric",
    month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", weekday: "short",
  }).formatToParts(new Date(nowMs));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: +p.year, month: +p.month, day: +p.day,
    hour: +p.hour % 24, minute: +p.minute, weekday: weekdays[p.weekday] ?? 0,
  };
}
const addDays = (local, days) => {
  const d = new Date(Date.UTC(local.year, local.month - 1, local.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1,
    day: d.getUTCDate(), weekday: (local.weekday + days % 7 + 7) % 7 };
};
const fmtLocal = (l) => {
  const pad = (n) => String(n).padStart(2, "0");
  return `${l.year}-${pad(l.month)}-${pad(l.day)}T${pad(l.hour)}:${pad(l.minute)}`;
};

// Parse one explicit reminder request. Returns
// { title, localDateTime, recurrence, timezone, language } or
// { error: "past"|"missing_time"|"missing_title", language } or
// null when the text is not an explicit reminder create at all.
export function parseReminderRequest(text, {
  now = Date.now(), timezone = DEFAULT_TIMEZONE,
} = {}) {
  const raw = normalizeDigits(text).trim();
  if (!raw || !EXPLICIT_RE.test(raw)) return null;
  if (!approvedScheduleActions(raw).includes("create")) return null;
  if (approvedScheduleActions(raw).includes("cancel")) return null;
  const language = /[\u0600-\u06FF]/.test(raw) ? "ar" : "en";
  const tz = (() => { try { return cleanTimezone(timezone); }
    catch { return DEFAULT_TIMEZONE; } })();
  const today = localParts(now, tz);

  let recurrence = "once";
  if (/كل يوم|يومياً|يوميا|كل صباح|كل مساء|\bevery (?:day|morning|evening)\b|\bdaily\b/i.test(raw)) recurrence = "daily";
  else if (/كل أسبوع|كل اسبوع|أسبوعياً|اسبوعيا|\bevery week\b|\bweekly\b/i.test(raw)) recurrence = "weekly";
  else if (/كل شهر|شهرياً|شهريا|\bevery month\b|\bmonthly\b/i.test(raw)) recurrence = "monthly";

  // Relative: «بعد ساعة / ساعتين / 30 دقيقة», "in an hour / 30 minutes".
  let local = null;
  const rel = raw.match(/بعد\s+(ساعة|ساعتين|(\d{1,3})\s*(دقيقة|دقائق|ساعة|ساعات))|\bin\s+(an hour|(\d{1,3})\s*(minutes?|hours?))\b/i);
  if (rel) {
    let minutes = null;
    if (/ساعتين/.test(rel[0])) minutes = 120;
    else if (/^بعد\s+ساعة$/.test(rel[0].trim()) || /an hour/i.test(rel[0])) minutes = 60;
    else {
      const n = Number(rel[2] || rel[5]);
      minutes = /دقيق|minute/i.test(rel[0]) ? n : n * 60;
    }
    if (minutes && minutes <= 7 * 24 * 60) {
      local = localParts(now + minutes * 60_000, tz);
    }
  }

  if (!local) {
    // Clock time: 9, 9:30, 9 am/pm, الساعة 9 صباحًا/مساءً, word hours.
    let hour = null, minute = 0;
    const clock = raw.match(/(?:الساعة|ساعة|\bat\b)?\s*(\d{1,2})(?::(\d{2}))?\s*(صباحاً|صباحا|صباحًا|مساءً|مساءا|مساءً|ظهراً|ظهرا|am|pm|a\.m\.|p\.m\.)?/i);
    // Only accept a bare number when anchored by الساعة/at or am/pm.
    const anchored = clock && (/الساعة|ساعة|\bat\b/i.test(clock[0]) || clock[3]);
    if (anchored) {
      hour = Number(clock[1]); minute = Number(clock[2] || 0);
      const meridiem = clock[3] || "";
      if (/مساء|pm|p\.m/i.test(meridiem) && hour < 12) hour += 12;
      if (/صباح|am|a\.m/i.test(meridiem) && hour === 12) hour = 0;
      if (/ظهر/.test(meridiem) && hour < 12) hour = 12;
    } else {
      for (const [word, h] of Object.entries(AR_HOUR_WORDS)) {
        if (raw.includes(`الساعة ${word}`)) {
          hour = h;
          if (/مساء/.test(raw) && hour < 12) hour += 12;
          break;
        }
      }
    }
    if (hour === null || hour > 23 || minute > 59) {
      return { error: "missing_time", language };
    }
    let dayOffset = null;
    if (/بعد غد|بعد بكرة|day after tomorrow/i.test(raw)) dayOffset = 2;
    else if (/غدًا|غداً|غدا|بكرة|بكره|\btomorrow\b/i.test(raw)) dayOffset = 1;
    else if (/اليوم|\btoday\b/i.test(raw)) dayOffset = 0;
    else {
      for (const [re, wd] of WEEKDAYS) {
        if (re.test(raw)) {
          dayOffset = (wd - today.weekday + 7) % 7;
          break;
        }
      }
    }
    const explicitDay = dayOffset !== null;
    if (dayOffset === null) dayOffset = 0;
    let date = addDays(today, dayOffset);
    local = { ...date, hour, minute };
    const when = zonedTimeToUtc({ ...local, second: 0 }, tz).getTime();
    if (when <= now) {
      if (explicitDay && recurrence === "once" && dayOffset === 0) {
        return { error: "past", language };
      }
      // No day named (or recurring): the next such clock time.
      date = addDays(today, dayOffset + (recurrence === "weekly" ? 7 : 1));
      local = { ...date, hour, minute };
    }
  }

  // Title: strip the request scaffolding, keep the user's words.
  let title = raw
    .replace(/ذكّرني|ذكرني|ذكّريني|ذكريني|\bremind me\b|\bset (?:a |the )?reminder\b|اضبط (?:لي )?تذكير(?:اً|ا)?|أنشئ تذكير(?:اً|ا)?|انشئ تذكير(?:اً|ا)?/gi, " ")
    .replace(/بعد غد|بعد بكرة|غدًا|غداً|غدا|بكرة|بكره|اليوم|\bday after tomorrow\b|\btomorrow\b|\btoday\b/gi, " ")
    .replace(/كل يوم|يومياً|يوميا|كل صباح|كل مساء|كل أسبوع|كل اسبوع|أسبوعياً|اسبوعيا|كل شهر|شهرياً|شهريا|\bevery (?:day|morning|evening|week|month)\b|\bdaily\b|\bweekly\b|\bmonthly\b/gi, " ")
    .replace(/(?:الساعة|ساعة)\s*(?:\d{1,2}(?::\d{2})?|الواحدة|الثانية عشرة|الحادية عشرة|الثانية|الثالثة|الرابعة|الخامسة|السادسة|السابعة|الثامنة|التاسعة|العاشرة)\s*(?:صباحاً|صباحا|صباحًا|مساءً|مساءا|ظهراً|ظهرا)?/gi, " ")
    .replace(/\bat\s+\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)?\b/gi, " ")
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, " ")
    .replace(/بعد\s+(?:ساعة|ساعتين|\d{1,3}\s*(?:دقيقة|دقائق|ساعة|ساعات))|\bin\s+(?:an hour|\d{1,3}\s*(?:minutes?|hours?))\b/gi, " ")
    .replace(/يوم\s+(?:الأحد|الاحد|الاثنين|الإثنين|الثلاثاء|الأربعاء|الاربعاء|الخميس|الجمعة|السبت)|\b(?:on\s+)?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi, " ")
    .replace(/\s+/g, " ").trim()
    .replace(/^(?:ب|ل|أن|ان|to|for|about)\s+/i, "")
    .replace(/^ب(?=[\u0600-\u06FF]{3,})/, "")
    .replace(/[.!؟?،,]+$/g, "").trim();
  if (title.length < 2) return { error: "missing_title", language };
  return {
    title: title.slice(0, 160),
    localDateTime: fmtLocal(local),
    recurrence, timezone: tz, language,
  };
}

// The request to act on: the latest user message when it is an
// explicit reminder, or the previous explicit reminder when the
// latest message is a short consent («أوافق، اضبط التذكير»).
export function reminderRequestFromMessages(messages) {
  const users = (Array.isArray(messages) ? messages : [])
    .filter((m) => m?.role === "user" && typeof m.content === "string")
    .map((m) => m.content);
  if (!users.length) return null;
  const last = users[users.length - 1];
  if (EXPLICIT_RE.test(normalizeDigits(last))) return last;
  if (CONSENT_RE.test(last.trim()) || /اضبط التذكير|set (?:it|the reminder)/i.test(last)) {
    for (let i = users.length - 2; i >= 0; i--) {
      if (EXPLICIT_RE.test(normalizeDigits(users[i]))) return users[i];
    }
  }
  return null;
}

export function isExplicitReminderRequest(messages) {
  return reminderRequestFromMessages(messages) !== null;
}

// Plain-route honesty block for explicit reminders the parser could
// not settle (agent unavailable): ask for the missing detail, never
// claim there is no scheduling tool.
export const REMINDER_PLAIN_BLOCK =
  "- The user asked for a reminder. Fteen DOES have reminders " +
  "(«القادمة» / Upcoming in Schedules); never say you have no " +
  "scheduling tool or cannot set reminders. The exact time or " +
  "title was not clear enough to create it automatically, so ask " +
  "one short question for the missing detail (day, time, and what " +
  "to remind them about) in the user's language, and do not claim " +
  "anything was scheduled yet.";

async function dedupeId(ownerId, parsed) {
  const material = `${ownerId}|${parsed.title}|${parsed.localDateTime}|${parsed.recurrence}`;
  try {
    const digest = await crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode(material));
    const hex = [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    return `rem-${hex.slice(0, 40)}`;
  } catch {
    return undefined;
  }
}

export function reminderConfirmation(parsed, schedule, deduped) {
  const when = parsed.localDateTime.replace("T", " ");
  const recurAr = { daily: " يومياً", weekly: " أسبوعياً", monthly: " شهرياً" }[parsed.recurrence] || "";
  const recurEn = { daily: " daily", weekly: " weekly", monthly: " monthly" }[parsed.recurrence] || "";
  if (parsed.language === "ar") {
    return `${deduped ? "هذا التذكير مضبوط من قبل" : "ضبطت التذكير"}: «${parsed.title}»${recurAr} — ${when} (${parsed.timezone}). بيظهر في «القادمة»، والتنبيه داخل التطبيق عند الاستحقاق.`;
  }
  return `${deduped ? "That reminder is already set" : "Reminder set"}: “${parsed.title}”${recurEn} — ${when} (${parsed.timezone}). It will show under Upcoming, with an in-app notification when due.`;
}

// Try to create the reminder deterministically. Returns null when
// this is not an explicit reminder request (caller continues
// normally), { clarification } when explicit but unsettled, or
// { text, schedule, deduped } after a verified KV create.
export async function tryCreateReminder({
  env, messages, ownerId, timezone = DEFAULT_TIMEZONE,
  now = Date.now(), createImpl = createSchedule,
} = {}) {
  const request = reminderRequestFromMessages(messages);
  if (!request) return null;
  const parsed = parseReminderRequest(request, { now, timezone });
  if (!parsed) return null;
  if (parsed.error) {
    const ar = parsed.language === "ar";
    return {
      clarification: true,
      text: parsed.error === "past"
        ? (ar ? "هذا الوقت مضى اليوم. اختر وقتاً قادماً وسأضبط التذكير فوراً."
              : "That time has already passed today. Give me a future time and I'll set the reminder right away.")
        : parsed.error === "missing_title"
          ? (ar ? "بماذا أذكّرك؟ اكتب نص التذكير وسأضبطه."
                : "What should I remind you about? Tell me the reminder text and I'll set it.")
          : (ar ? "متى أذكّرك بالضبط؟ اكتب اليوم والساعة (مثل: غداً الساعة 9 صباحاً) وسأضبط التذكير فوراً."
                : "When exactly should I remind you? Give the day and time (e.g. tomorrow at 9 am) and I'll set it right away."),
    };
  }
  if (!ownerId) return { clarification: true, text: parsed.language === "ar"
    ? "تعذّر ضبط التذكير الآن لأن الجلسة غير مربوطة. أعد فتح التطبيق وحاول مرة أخرى."
    : "I couldn't set the reminder because the session isn't bound. Reopen the app and try again." };
  try {
    const { schedule, deduped } = await createImpl(env, ownerId, {
      kind: "reminder", title: parsed.title, message: parsed.title,
      localDateTime: parsed.localDateTime, timezone: parsed.timezone,
      recurrence: parsed.recurrence,
      clientRequestId: await dedupeId(ownerId, parsed),
    }, { now });
    return {
      text: reminderConfirmation(parsed, schedule, deduped),
      schedule: toPublicSchedule(schedule), deduped: Boolean(deduped),
      parsed,
    };
  } catch (err) {
    return {
      clarification: true, failed: true,
      text: parsed.language === "ar"
        ? "تعذّر ضبط التذكير الآن. لم يُحفظ شيء، جرّب بعد قليل أو من صفحة «القادمة»."
        : "The reminder couldn't be set right now. Nothing was saved; try again shortly or from Upcoming.",
      error: err?.code || "schedule_failed",
    };
  }
}
