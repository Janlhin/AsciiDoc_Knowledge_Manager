/**
 * i18n dictionary fragment — spaced-repetition review queue (issue #470).
 * Namespaces: review.* / cmd.reviewOpenDue / app.ribbonReview /
 * settings.corePlugin.review* / settings.section.review / settings.review*.
 * `zh` is keyed against `en` so a missing translation is a type error.
 */
export const en = {
  // ---- plugin row + settings section ----
  "settings.corePlugin.review": "Spaced review",
  "settings.corePlugin.reviewDesc":
    "Review notes due via their review_due document attribute or YAML field with Again / Tomorrow / One week ratings; off by default.",
  "settings.section.review": "Review",
  "settings.reviewDueField": "Due field",
  "settings.reviewDueFieldDesc":
    "Document attribute / frontmatter key holding the next due date. Use SR-Due to share dates with Obsidian Spaced Repetition.",
  "settings.reviewMaxPerDay": "Notes per day",
  "settings.reviewMaxPerDayDesc":
    "Maximum number of due notes listed in the review queue each day.",
  // ---- shell entry points + command ----
  "app.ribbonReview": "Review queue",
  "cmd.reviewOpenDue": "Review: open due notes",
  // ---- panel ----
  "review.title": "Review",
  "review.dueCount": "{count} due",
  "review.empty": "No notes due for review",
  "review.emptyHint":
    "Add a review_due attribute (:review_due: in .adoc, review_due in YAML frontmatter) to enroll a note.",
  "review.dueLabel": "Due {date}",
  "review.again": "Again",
  "review.tomorrow": "Tomorrow",
  "review.week": "One week",
  "review.actionsAria": "Rate this review",
  "review.writeFailed": "Could not update the review fields for this note.",
} as const;

export const zh: Record<keyof typeof en, string> = {
  "settings.corePlugin.review": "间隔复习",
  "settings.corePlugin.reviewDesc":
    "按到期属性（review_due 文档属性或 YAML）列出待复习笔记，用「重来 / 明天 / 一周」评级回写；默认关闭。",
  "settings.section.review": "复习",
  "settings.reviewDueField": "到期字段",
  "settings.reviewDueFieldDesc":
    "保存下次复习日期的文档属性 / frontmatter 键名；填 SR-Due 可与 Obsidian Spaced Repetition 互通。",
  "settings.reviewMaxPerDay": "每日笔记数",
  "settings.reviewMaxPerDayDesc": "复习队列每天最多列出的到期笔记数。",
  "app.ribbonReview": "复习队列",
  "cmd.reviewOpenDue": "复习：打开到期笔记",
  "review.title": "复习",
  "review.dueCount": "{count} 篇到期",
  "review.empty": "没有到期的复习笔记",
  "review.emptyHint":
    "在笔记里添加 review_due 属性（.adoc 写 :review_due:，YAML 写 review_due）即可加入复习队列。",
  "review.dueLabel": "到期 {date}",
  "review.again": "重来",
  "review.tomorrow": "明天",
  "review.week": "一周",
  "review.actionsAria": "为本条复习评级",
  "review.writeFailed": "无法更新该笔记的复习字段。",
};
