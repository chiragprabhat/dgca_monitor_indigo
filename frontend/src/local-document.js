import { diffArrays } from 'diff'
import { isBasicSummarySentence } from '../../backend/node_api/src/services/basic-summary-text.js'

export const MAX_PDF_BYTES = 40 * 1024 * 1024
export const DOCUMENT_TTL_MS = 60 * 60 * 1000
export const isDocumentCurrent = (document, now = Date.now()) => Boolean(document && document.expiresAt > now)

const normalize = text => text.normalize('NFKC').replace(/\u00ad/g, '').replace(/\s+/g, ' ').trim()
const canonical = text => normalize(text).toLowerCase()
const number = /\b\d+(?:[.,]\d+)*(?:\s*(?:%|days?|hours?|minutes?|months?|years?|kg|km|metres?|feet|ft|knots?))?(?!\w)/gi
const requirement = /\b(?:shall|must|required|may not|prohibit\w*|responsib\w*|eligible|eligibility|exempt\w*|unless|records?|procedures?)\b/i
const date = /\b(?:deadlines?|effective|no later than|within|due by|before|after)\b|\b\d{1,2}[./-]\d{1,2}[./-]\d{4}\b|\b\d{1,2}\s+(?:Jan\w*|Feb\w*|Mar\w*|Apr\w*|May|Jun\w*|Jul\w*|Aug\w*|Sep\w*|Oct\w*|Nov\w*|Dec\w*)\s+\d{4}\b/i
const quantity = /\b\d[\d,.]*\s*(?:%|days?\b|hours?\b|minutes?\b|months?\b|years?\b|kg\b|km\b|metres?\b|feet\b|ft\b|knots?\b)|\b(?:at least|maximum|minimum|threshold|up to|not exceed)\b/i
const statedDate = /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4}|\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4})\b/gi
const pageNumber = /^(?:page\s+\d+(?:\s+of\s+\d+)?|\d+\s*\/\s*\d+)$/i
const clause = /^(?:(section|clause|paragraph)\s+)?(\d+(?:\.\d+)*)(?:[.):]|(?<=\d)\s)(?:\s+|(?<=\s))(.+)$/i
const heading = /^(?:[A-Z][A-Z &/–-]{4,69}|(?:Section|Chapter|Part|Appendix|Annex)\s+[A-Z0-9]+[.: –-]+.{1,80})$/
const sentences = text => text.match(/[^!?]+?(?:[!?]|\.(?=\s+[A-Z(“"]|$)|$)/g)?.map(normalize).filter(Boolean) ?? []

// Strip repeated margin text from analysis. Search uses the original, page-scoped text.
function provisions(document) {
  const margins = new Map()
  for (const page of document.pages) {
    if (page.lines.length < 4) continue
    const edges = [page.lines[0], page.lines.at(-1)]
    for (const edge of new Set(edges.map(canonical))) {
      if (edge && !clause.test(edge) && !requirement.test(edge)) margins.set(edge, (margins.get(edge) ?? 0) + 1)
    }
  }
  const repeated = text => (margins.get(canonical(text)) ?? 0) >= Math.max(3, Math.ceil(document.pages.length * 0.6))
  const result = []
  let section = ''
  for (const page of document.pages) {
    let current
    const finish = () => {
      if (!current) return
      for (const text of current.id ? [normalize(current.text)] : sentences(current.text)) {
        if (text) result.push({ ...current, text, key: canonical(text) })
      }
      current = null
    }
    page.lines.forEach((raw, index) => {
      const text = normalize(raw)
      if (!text) { finish(); return }
      if (pageNumber.test(text) || ((index === 0 || index === page.lines.length - 1) && repeated(text))) return
      const match = text.match(clause)
      if (heading.test(text) && (!requirement.test(text) || /^(?:Section|Chapter|Part|Appendix|Annex)\s/.test(text))) {
        finish()
        section = text
      } else if (match) {
        finish()
        current = { id: match[2], section, page: page.number, text: match[3] }
      } else if (current) {
        current.text += ' ' + text
      } else {
        current = { id: '', section, page: page.number, text }
      }
    })
    finish()
  }
  return result
}

export function summarizeDocument(document) {
  const source = provisions(document)
  const title = document.pages[0]?.lines.find(line => normalize(line).length >= 4 && !pageNumber.test(line))
  const excerpt = ({ text, page }) => ({ text, page })
  const groups = [
    ['Purpose', /\b(?:purpose|scope|objective|applies to|intended to)\b/i, 2],
    ['Regulatory requirements and key provisions', requirement, 5],
    ['Dates and deadlines', date, 4],
    ['Numerical limits and thresholds', quantity, 4]
  ].map(([label, pattern, limit]) => ({ label, items: source.filter(item => pattern.test(item.text)).slice(0, limit).map(excerpt) }))
  const substantive = source.filter(item => item.text.length >= 30 && isBasicSummarySentence(item.text))
  const key = substantive.filter(item => requirement.test(item.text) || date.test(item.text) || quantity.test(item.text))
  return {
    title: title ? { text: normalize(title), page: 1 } : null,
    overview: substantive.slice(0, 2).map(excerpt),
    groups: [...groups, { label: 'Major takeaways', items: key.slice(0, 3).map(excerpt) }].filter(group => group.items.length)
  }
}

function groupsForQuery(query) {
  const groups = [[]]
  for (const token of query.trim().matchAll(/"([^"]+)"|([^\s"]+)/g)) {
    if (token[2]?.toUpperCase() === 'OR') groups.push([])
    else groups.at(-1).push(canonical(token[1] ?? token[2]))
  }
  return groups.filter(group => group.length)
}

export function searchDocument(document, query) {
  const groups = groupsForQuery(query.slice(0, 250))
  if (!groups.length) return []
  return document.pages.flatMap(page => {
    const display = normalize(page.lines.join(' '))
    const folded = display.toLowerCase()
    const terms = [...new Set(groups.filter(group => group.every(term => folded.includes(term))).flat())]
    if (!terms.length) return []
    const offset = Math.min(...terms.map(term => folded.indexOf(term)))
    const start = Math.max(0, offset - 80)
    const end = Math.min(display.length, offset + 170)
    return [{ page: page.number, terms, snippet: (start ? '…' : '') + display.slice(start, end) + (end < display.length ? '…' : '') }]
  })
}

export function highlightedParts(text, terms) {
  if (!terms?.length) return [{ text, match: false }]
  const pattern = [...terms].sort((a, b) => b.length - a.length)
    .map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  return text.split(new RegExp(`(${pattern})`, 'gi')).map((part, index) => ({ text: part, match: index % 2 === 1 }))
}

function words(text) {
  return new Set(text.match(/[\p{L}]{2,}/gu) ?? [])
}

function related(left, right) {
  const sectionMatches = canonical(left.section) === canonical(right.section)
  if (left.id && left.id === right.id && sectionMatches) return 2
  const overlap = [...left.words].filter(word => right.words.has(word)).length
  return overlap / (left.words.size + right.words.size - overlap || 1)
}

function interpretation(before, after) {
  const oldDates = before.text.match(statedDate)
  const newDates = after.text.match(statedDate)
  if (oldDates?.length === 1 && newDates?.length === 1 && canonical(oldDates[0]) !== canonical(newDates[0]) &&
      before.key.replace(statedDate, '#') === after.key.replace(statedDate, '#')) {
    const label = /\beffective\b/i.test(after.text) ? 'The stated effective date'
      : /\b(?:deadline|no later than|due by)\b/i.test(after.text) ? 'The stated deadline' : 'The stated date'
    return { explanation: `${label} changes from ${oldDates[0]} to ${newDates[0]}.` }
  }
  const a = before.text.match(number) ?? []
  const b = after.text.match(number) ?? []
  const pairs = a.flatMap((value, index) => value !== b[index] ? [[value, b[index]]] : [])
  if (a.length === b.length && pairs.length && before.key.replace(number, '#') === after.key.replace(number, '#')) {
    const explanation = 'The provision changes ' + pairs.map(([oldValue, newValue]) => `${oldValue} to ${newValue}`).join(', ') + '.'
    const duration = value => value.match(/^(\d+)\s+(days?|hours?|minutes?|months?|years?)$/i)
    const old = duration(pairs[0][0])
    const next = duration(pairs[0][1])
    const directDeadline = after.text.match(/\b(?:shall|must)\s+(.{1,90}?)\s+within\s+\d+\s+(?:days?|hours?|minutes?|months?|years?)\b/i)
    if (pairs.length === 1 && old && next && old[2].toLowerCase().replace(/s$/, '') === next[2].toLowerCase().replace(/s$/, '') &&
        directDeadline && Number(old[1]) !== Number(next[1]) && !/\b(?:unless|except|not|may|provided that)\b/i.test(after.text)) {
      const earlier = Number(next[1]) < Number(old[1])
      return { explanation: `The deadline to ${directDeadline[1]} changes from ${old[0]} to ${next[0]}.`,
        implication: earlier ? 'The required action must be completed sooner.' : 'The revised text allows more time for the required action.' }
    }
    if (pairs.length === 1 && /\b(?:maximum|minimum|threshold|not exceed|at least|up to)\b/i.test(after.text)) {
      return { explanation: `The stated limit changes from ${pairs[0][0]} to ${pairs[0][1]}.` }
    }
    return { explanation }
  }
  return { explanation: 'The matched passages use different wording. Review both passages to determine the effect.', uncertain: true }
}

export function compareLocalDocuments(older, newer) {
  const left = provisions(older)
  const right = provisions(newer)
  const available = new Map()
  for (const item of right) {
    const key = JSON.stringify([canonical(item.section), item.id, item.key])
    if (!available.has(key)) available.set(key, [])
    available.get(key).push(item)
  }
  const used = new Set()
  let unchanged = 0
  const removed = left.filter(item => {
    const match = available.get(JSON.stringify([canonical(item.section), item.id, item.key]))?.pop()
    if (!match) return true
    unchanged++
    used.add(match)
    return false
  })
  const added = right.filter(item => !used.has(item))
  for (const item of [...removed, ...added]) item.words = words(item.key)

  // Bound fuzzy matching on very large lists. Unique fixed clause references still match.
  const fuzzy = removed.length * added.length <= 250000
  const best = (item, pool) => {
    let top, score = 0, tied = false
    for (const candidate of pool) {
      const value = related(item, candidate)
      if (value < (fuzzy ? 0.74 : 2)) continue
      if (value === score) tied = true
      if (value > score) { top = candidate; score = value; tied = false }
    }
    return tied ? undefined : top
  }
  const clauseIndex = items => {
    const index = new Map()
    for (const item of items.filter(item => item.id)) {
      const key = JSON.stringify([canonical(item.section), item.id])
      index.set(key, [...(index.get(key) ?? []), item])
    }
    return index
  }
  const originalClauses = clauseIndex(removed)
  const revisedClauses = clauseIndex(added)
  const pool = (item, index, items) => fuzzy ? items : index.get(JSON.stringify([canonical(item.section), item.id])) ?? []
  const changes = []
  const paired = new Set()
  const change = (category, before, after, explanation) => {
    const item = after ?? before
    const reference = [item.section, item.id && 'Clause ' + item.id].filter(Boolean).join(' · ')
    const important = [before, after].some(part => part && (requirement.test(part.text) || date.test(part.text) || quantity.test(part.text)))
    changes.push({ category, before, after, reference, important, ...explanation })
  }
  for (const item of removed) {
    const match = best(item, pool(item, revisedClauses, added))
    if (match && !paired.has(match) && best(match, pool(match, originalClauses, removed)) === item) {
      paired.add(match)
      change('Modified', item, match, interpretation(item, match))
    } else {
      change('Removed', item, null, { explanation: 'No reliable counterpart was identified in Document B.' })
    }
  }
  for (const item of added.filter(item => !paired.has(item))) {
    change('Added', null, item, { explanation: 'No reliable counterpart was identified in Document A.' })
  }
  changes.sort((a, b) => Number(b.important) - Number(a.important))
  const stats = { Added: 0, Removed: 0, Modified: 0, Unchanged: unchanged }
  for (const item of changes) stats[item.category]++
  return { stats, changes, fuzzy }
}

export function localTextDifferences(older, newer) {
  const lines = document => document.pages.flatMap(page => page.lines.map(normalize).filter(Boolean))
  const diff = diffArrays(lines(older), lines(newer), { timeout: 1000, maxEditLength: 3000 })
  return diff?.map(chunk => ({ type: chunk.added ? 'added' : chunk.removed ? 'removed' : 'same', lines: chunk.value })) ?? null
}
