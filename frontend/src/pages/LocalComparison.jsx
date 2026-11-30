import React, { useCallback, useState } from 'react'
import { LocalPdf } from '../components/LocalPdf'
import { compareLocalDocuments, isDocumentCurrent, localTextDifferences } from '../local-document'
import './LocalDocuments.css'

function Passage({ label, passage }) {
  return <div className="pdf-passage">
    <strong>{label}</strong>{passage && <span className="pdf-reference">p. {passage.page}</span>}
    <p>{passage?.text ?? 'No matching provision'}</p>
  </div>
}

function ComparisonResult({ result, older, newer }) {
  const [details, setDetails] = useState(undefined)
  const [visible, setVisible] = useState(20)
  const { changes, stats } = result
  const major = changes.filter(change => change.important).slice(0, 3)
  return <div className="pdf-comparison-results">
    <section className="pdf-executive">
      <h4>Executive comparison summary</h4>
      <p>{changes.length ? `The comparison identified ${stats.Modified} modified, ${stats.Added} added and ${stats.Removed} removed provisions.`
        : 'No substantive differences were detected in the extracted provisions.'}</p>
      {major.length > 0 && <ul>{major.map((change, index) => <li key={index}>
        <strong>{change.reference || change.category}</strong> · {change.category === 'Modified' ? change.explanation : change.after?.text ?? change.before?.text}
      </li>)}</ul>}
      <p className="pdf-muted">Based on extracted text and clause matching. Check the source pages before relying on a change.</p>
    </section>
    <div className="pdf-stat-grid" aria-label="Change overview">{Object.entries(stats).map(([name, count]) => (
      <div key={name}><span>{name}</span><strong>{count}</strong></div>
    ))}</div>
    {!result.fuzzy && <p className="pdf-muted">For this large comparison, unmatched text was paired only by numbered clause. Unnumbered revisions may appear separately as additions and removals.</p>}
    {changes.length > 0 && <h4>Detailed changes</h4>}
    {changes.slice(0, visible).map((change, index) => <article className="pdf-result pdf-change" key={index}>
      <div className="pdf-file-heading">
        <strong>{change.reference || `${change.category} provision ${index + 1}`}</strong>
        <span className={`badge badge-${{ Added: 'success', Removed: 'error', Modified: 'info' }[change.category]}`}>{change.category}</span>
      </div>
      <p>{change.explanation}</p>
      {change.implication && <p><strong>Practical implication</strong> · {change.implication}</p>}
      {change.uncertain && <p className="pdf-muted">Interpretation uncertain</p>}
      <div className="pdf-doc-grid">
        <Passage label="Original · Document A" passage={change.before} />
        <Passage label="Revised · Document B" passage={change.after} />
      </div>
    </article>)}
    {changes.length > visible && <button className="btn-ghost" type="button" onClick={() => setVisible(count => count + 20)}>Show more changes</button>}
    <details className="pdf-diff" onToggle={event => {
      if (event.currentTarget.open && details === undefined) setDetails(localTextDifferences(older, newer))
    }}>
      <summary>View Detailed Text Differences</summary>
      {details === null && <p>These documents exceed the detailed diff processing limit. The provision comparison above is available.</p>}
      {details && <>
        <p className="pdf-muted">Green lines were added and red lines removed. Reordering can appear here even when provisions are unchanged.</p>
        {details.length > 400 && <p className="pdf-muted">Showing the first 400 text-difference groups.</p>}
        {details.slice(0, 400).map((chunk, index) => chunk.type === 'same'
          ? <details className="pdf-diff-block" key={index}><summary>{chunk.lines.length} unchanged lines</summary><pre>{chunk.lines.slice(0, 200).join('\n')}</pre></details>
          : <pre key={index} className={`pdf-diff-block pdf-diff-${chunk.type}`}>{chunk.lines.slice(0, 200).map(line => (chunk.type === 'added' ? '+ ' : '− ') + line).join('\n')}{chunk.lines.length > 200 ? '\n… Additional lines omitted' : ''}</pre>)}
      </>}
    </details>
  </div>
}

export default function LocalComparison() {
  const [a, setA] = useState(null)
  const [b, setB] = useState(null)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const older = isDocumentCurrent(a) ? a : null
  const newer = isDocumentCurrent(b) ? b : null
  const ready = older?.hasText && newer?.hasText
  const replace = useCallback((setter, value) => {
    setter(value)
    setResult(null)
    setError('')
  }, [])
  const replaceA = useCallback(value => replace(setA, value), [replace])
  const replaceB = useCallback(value => replace(setB, value), [replace])
  const compare = () => {
    if (!isDocumentCurrent(a) || !isDocumentCurrent(b) || !ready) return
    try {
      setResult(compareLocalDocuments(a, b))
      setError('')
    } catch {
      setResult(null)
      setError('The comparison could not be completed. Try shorter documents.')
    }
  }

  return <div className="local-documents">
    <p className="pdf-intro">Select the original and revised PDFs to compare changes by provision. Both files stay in this browser.</p>
    <div className="pdf-doc-grid">
      <LocalPdf title="Document A — Older / Original" document={a} onChange={replaceA} />
      <LocalPdf title="Document B — Newer / Revised" document={b} onChange={replaceB} />
    </div>
    <div className="pdf-actions pdf-comparison-action">
      <button className="btn-primary" type="button" disabled={!ready} onClick={compare}>Compare Documents</button>
      {!ready && <span className="pdf-muted">Select two PDFs with extractable text to compare.</span>}
    </div>
    {error && <p className="pdf-error" role="alert">{error}</p>}
    {result && ready && <ComparisonResult key={JSON.stringify(result.stats)} result={result} older={older} newer={newer} />}
  </div>
}
