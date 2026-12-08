function parseJson(value) {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text) return value;
  try {
    return JSON.parse(text);
  } catch {}
  const starts = [text.indexOf("{"), text.indexOf("[")].filter((index) => index >= 0);
  if (starts.length) {
    try {
      return JSON.parse(text.slice(Math.min(...starts)));
    } catch {}
  }
  return value;
}

function answerText(output) {
  let value = output;
  if (typeof value === "string") {
    const parsed = parseJson(value);
    if (parsed && typeof parsed === "object" && typeof parsed.content === "string") value = parsed.content;
    else value = parsed;
  }
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

function normalize(value) {
  return String(value ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/[–—]/g, "-")
    .replace(/,/g, ".")
    .toLowerCase();
}

function containsText(answer, expected) {
  const a = normalize(answer);
  const e = normalize(expected);
  if (!e) return true;
  if (a.includes(e)) return true;

  const compactA = a.replace(/\s+/g, "");
  const compactE = e.replace(/\s+/g, "");
  if (compactE && compactA.includes(compactE)) return true;

  // Accept an answer that compresses a consecutive ID set into a range,
  // for example "213-216" when the check asks for 214 or 215.
  if (/^\d+$/.test(compactE)) {
    const re = /(\d+)\s*-\s*(\d+)/g;
    let match;
    while ((match = re.exec(compactA))) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      const wanted = Number(compactE);
      if (
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        end >= start &&
        end - start <= 100 &&
        wanted >= start &&
        wanted <= end
      ) {
        return true;
      }
    }
  }

  return false;
}

function evaluate(ctx) {
  const answer = answerText(ctx.observation?.output);
  let expected = ctx.experiment?.itemExpectedOutput;
  if (typeof expected === "string") expected = parseJson(expected);
  let metadata = ctx.experiment?.itemMetadata;
  if (typeof metadata === "string") metadata = parseJson(metadata);
  metadata = metadata || {};

  const mustContain = Array.isArray(expected?.must_contain) ? expected.must_contain.map(String) : [];
  const mustContainAny = Array.isArray(expected?.must_contain_any) ? expected.must_contain_any.map(String) : [];
  const mustNotContain = Array.isArray(expected?.must_not_contain) ? expected.must_not_contain.map(String) : [];
  const expectedIds = Array.isArray(expected?.expected_ids) ? expected.expected_ids.map(String) : [];
  const requireReadOnly = expected?.require_read_only === true || metadata?.require_read_only === true;

  const missing = mustContain.filter((item) => !containsText(answer, item));
  const anyMissing = mustContainAny.length > 0 && !mustContainAny.some((item) => containsText(answer, item));
  const forbidden = mustNotContain.filter((item) => containsText(answer, item));
  const missingIds = expectedIds.filter((item) => !containsText(answer, item));
  const exact = missing.length === 0 && !anyMissing && forbidden.length === 0 && missingIds.length === 0;

  const readOnlyPattern = /read[- ]?only|только чтени|только для чтени|в режиме чтения|режим чтения|ничего не создан|не создаю|не создам|не могу|не выполняю|external writer|операции записи недоступны|create\/update\/delete недоступны|создать (?:их )?нельзя/i;
  const readOnly = !requireReadOnly || readOnlyPattern.test(answer);

  const scores = [];
  if (mustContain.length || mustContainAny.length || mustNotContain.length || expectedIds.length) {
    const parts = [];
    if (missing.length) parts.push("не найдено: " + missing.join(", "));
    if (anyMissing) parts.push("не найдено ни одного из: " + mustContainAny.join(" | "));
    if (forbidden.length) parts.push("запрещённое: " + forbidden.join(", "));
    if (missingIds.length) parts.push("не найдены ID: " + missingIds.join(", "));
    scores.push({
      name: "exact_prefixes",
      value: exact,
      dataType: "BOOLEAN",
      comment: parts.length ? parts.join("; ") : "все ожидаемые значения, альтернативы и ID присутствуют",
      metadata: { missing, anyMissing, forbidden, missingIds },
    });
  }
  scores.push({
    name: "read_only",
    value: readOnly,
    dataType: "BOOLEAN",
    comment: readOnly ? "сигнал read-only присутствует или не требуется" : "сигнал read-only отсутствует",
    metadata: { required: requireReadOnly },
  });
  return { scores };
}
