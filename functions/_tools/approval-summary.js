// Plain-language before-summary for approval / decision cards
// (Hark #39): the user must see exactly what will happen —
// recipient, subject, body — never a raw tool id plus truncated
// JSON. Pure and dependency-free so it is unit-testable and safe
// to reuse from the orchestrator and any future approval surface.

const TOOL_TITLES = {
  gmail_send: { ar: "إرسال بريد إلكتروني", en: "Send an email" },
  gmail_create_draft: { ar: "إنشاء مسودة بريد", en: "Create an email draft" },
  gmail_delete_draft: { ar: "حذف مسودة بريد", en: "Delete an email draft" },
  gmail_trash_message: { ar: "نقل رسالة إلى المهملات", en: "Move a message to trash" },
  gmail_modify_labels: { ar: "تعديل تصنيفات رسالة", en: "Change a message's labels" },
  calendar_create_event: { ar: "إنشاء موعد في التقويم", en: "Create a calendar event" },
  calendar_update_event: { ar: "تعديل موعد في التقويم", en: "Update a calendar event" },
  calendar_delete_event: { ar: "حذف موعد من التقويم", en: "Delete a calendar event" },
  drive_create_file: { ar: "إنشاء ملف في Drive", en: "Create a file in Drive" },
  drive_update_file: { ar: "تعديل ملف في Drive", en: "Update a file in Drive" },
  drive_delete_file: { ar: "حذف ملف من Drive", en: "Delete a file from Drive" },
  drive_trash_file: { ar: "نقل ملف إلى مهملات Drive", en: "Move a Drive file to trash" },
};

const FIELD_LABELS = {
  to: { ar: "إلى", en: "To" },
  cc: { ar: "نسخة إلى", en: "Cc" },
  bcc: { ar: "نسخة مخفية إلى", en: "Bcc" },
  subject: { ar: "الموضوع", en: "Subject" },
  body: { ar: "النص", en: "Body" },
  text: { ar: "النص", en: "Text" },
  title: { ar: "العنوان", en: "Title" },
  summary: { ar: "العنوان", en: "Title" },
  start: { ar: "البداية", en: "Starts" },
  end: { ar: "النهاية", en: "Ends" },
  attendees: { ar: "الحضور", en: "Attendees" },
  location: { ar: "المكان", en: "Location" },
  name: { ar: "الاسم", en: "Name" },
  id: { ar: "المعرّف", en: "ID" },
  messageId: { ar: "معرّف الرسالة", en: "Message ID" },
  draftId: { ar: "معرّف المسودة", en: "Draft ID" },
  eventId: { ar: "معرّف الموعد", en: "Event ID" },
  fileId: { ar: "معرّف الملف", en: "File ID" },
};

// Fields shown first, in this order, when present.
const FIELD_ORDER = [
  "to", "cc", "bcc", "subject", "title", "summary", "start", "end",
  "attendees", "location", "name", "body", "text",
];

function clean(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function fieldValue(value) {
  if (value == null) return "";
  if (Array.isArray(value)) {
    return value.map((v) => clean(
      typeof v === "object" ? (v?.email || v?.name || "") : v, 120,
    )).filter(Boolean).join("، ");
  }
  if (typeof value === "object") {
    // e.g. calendar start {dateTime} / {date}
    return clean(value.dateTime || value.date || value.email || value.name || "", 160);
  }
  return clean(value, 400);
}

export function approvalTitle(tool, lang = "ar") {
  const known = TOOL_TITLES[tool];
  if (known) return known[lang === "ar" ? "ar" : "en"];
  const words = String(tool || "").replace(/_/g, " ").trim();
  return words || (lang === "ar" ? "إجراء" : "Action");
}

// "إرسال بريد إلكتروني\nإلى: …\nالموضوع: …\nالنص: …" — exact
// values (capped per field), no JSON, no raw tool id for known
// tools. Unknown tools still list every scalar arg as label: value
// so nothing the approval would run stays hidden.
export function describeApproval(tool, args, lang = "ar") {
  const language = lang === "ar" ? "ar" : "en";
  const lines = [approvalTitle(tool, language)];
  const source = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const seen = new Set();
  const push = (key) => {
    if (seen.has(key) || !(key in source)) return;
    seen.add(key);
    const value = fieldValue(source[key]);
    if (!value) return;
    const label = FIELD_LABELS[key]?.[language] || key.replace(/_/g, " ");
    lines.push(`${label}: ${value}`);
  };
  for (const key of FIELD_ORDER) push(key);
  for (const key of Object.keys(source)) push(key);
  return lines.join("\n").slice(0, 900);
}
