// Shared by the publication summary and the browser's page-cited PDF summary.
export function isBasicSummarySentence(text) {
  return !/^(government of india|office of|file no|dated?|page \d)/i.test(text) &&
    !/…{2,}|\.{4,}|_{3,}/.test(text) &&
    /^[A-Z(“"']/.test(text)
}
