import assert from 'node:assert/strict'
import test from 'node:test'
import {
  compareLocalDocuments, DOCUMENT_TTL_MS, highlightedParts, isDocumentCurrent,
  localTextDifferences, searchDocument, summarizeDocument
} from '../src/local-document.js'
import { original, revised, textDocument } from './pdf-fixtures.js'

test('search matches any complete OR group, exact phrases and multiple words on the same page', () => {
  const document = textDocument(original)
  assert.deepEqual(searchDocument(document, 'OPERATORS reports').map(r => r.page), [1])
  assert.deepEqual(searchDocument(document, '"incident register" OR "operating weight"').map(r => r.page), [1, 2])
  assert.deepEqual(searchDocument(document, '"register incident"'), [])
  assert.deepEqual(searchDocument(document, 'OR ""'), [])
  const [{ terms, snippet }] = searchDocument(document, '"occurrence reports"')
  assert.ok(highlightedParts(snippet, terms).some(part => part.match && part.text === 'occurrence reports'))
  assert.deepEqual(highlightedParts('Match (a+b)', ['(a+b)']).filter(part => part.match).map(part => part.text), ['(a+b)'])
})

test('summaries stay grounded in each source and cite original pages', () => {
  const a = summarizeDocument(textDocument(original))
  const b = summarizeDocument(textDocument(revised))
  assert.match(a.title.text, /REPORTING STANDARD/)
  const limits = summary => summary.groups.find(group => group.label === 'Numerical limits and thresholds').items
  assert.ok(limits(a).some(item => item.text.includes('1,800 kg') && item.page === 1))
  assert.ok(limits(b).some(item => item.text.includes('1,600 kg') && item.page === 2))
  assert.doesNotMatch(JSON.stringify(a), /1,600 kg/)
  assert.equal(summarizeDocument(textDocument([[]])).title, null)
})

test('dates, numerical limits, deadlines, additions, removals and reordered clauses are classified', () => {
  const result = compareLocalDocuments(textDocument(original), textDocument(revised))
  assert.deepEqual(result.stats, { Added: 1, Removed: 1, Modified: 3, Unchanged: 2 })
  const deadline = result.changes.find(item => item.reference.includes('Clause 1'))
  assert.match(deadline.explanation, /30 days to 15 days/)
  assert.match(deadline.implication, /sooner/)
  assert.deepEqual([deadline.before.page, deadline.after.page], [1, 2])
  assert.ok(result.changes.some(change => change.explanation.includes('1,800 kg to 1,600 kg')))
  assert.ok(result.changes.some(change => change.explanation.includes('effective date changes from 1 January 2027 to 15 January 2027')))
  const diff = localTextDifferences(textDocument(original), textDocument(revised))
  assert.ok(diff.some(item => item.type === 'added') && diff.some(item => item.type === 'removed'))
})

test('formatting-only changes, page numbers and reordered sections do not count as substantive changes', () => {
  const formatted = [original[1], original[0]].map(lines => lines.map(line => line.replaceAll(' ', '  ')))
  assert.equal(compareLocalDocuments(textDocument(original), textDocument(formatted)).changes.length, 0)
  assert.equal(compareLocalDocuments(textDocument(original), textDocument(original)).changes.length, 0)
})

test('uncertain clause interpretation preserves both source passages', () => {
  const result = compareLocalDocuments(textDocument([['1. Operators must retain records.']]), textDocument([['1. Supervisors may archive records.']]))
  assert.equal(result.stats.Modified, 1)
  assert.equal(result.changes[0].uncertain, true)
  assert.equal(result.changes[0].implication, undefined)
})

test('expiration boundary and manual document removal', () => {
  const document = { expiresAt: DOCUMENT_TTL_MS }
  assert.equal(isDocumentCurrent(document, DOCUMENT_TTL_MS - 1), true)
  assert.equal(isDocumentCurrent(document, DOCUMENT_TTL_MS), false)
  assert.equal(isDocumentCurrent(null, 0), false)
})
