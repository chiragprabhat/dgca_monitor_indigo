import React, { useCallback, useState } from 'react'
import { LocalPdf } from '../components/LocalPdf'
import { highlightedParts, isDocumentCurrent, searchDocument } from '../local-document'
import './Pages.css'
import './LocalDocuments.css'

function Highlight({ text, terms }) {
  return highlightedParts(text, terms).map((part, index) => part.match
    ? <mark key={index}>{part.text}</mark>
    : <React.Fragment key={index}>{part.text}</React.Fragment>)
}

export default function SearchDocuments() {
  const [document, setDocument] = useState(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState(null)
  const [page, setPage] = useState(null)
  const current = isDocumentCurrent(document) ? document : null
  const changeDocument = useCallback(next => {
    setDocument(next)
    setQuery('')
    setResults(null)
    setPage(null)
  }, [])

  return (
    <div className="page-container local-documents">
      <section className="card">
        <div className="card-header"><h3>Search in Documents</h3></div>
        <p className="pdf-intro">Select a local PDF to read its summary and search its contents by page. The file stays in this browser.</p>
        <LocalPdf title="Source document" document={document} onChange={changeDocument} autoSummary />
      </section>
      {current?.hasText && <section className="card">
        <div className="card-header"><h3>Search document text</h3></div>
        <form className="pdf-search-form" onSubmit={event => {
          event.preventDefault()
          setPage(null)
          if (isDocumentCurrent(current)) setResults({ query: query.trim(), matches: searchDocument(current, query) })
        }}>
          <label htmlFor="local-pdf-search" className="pdf-sr-only">Search document text</label>
          <input id="local-pdf-search" type="search" placeholder="Search within the uploaded document..."
            value={query} maxLength={250} onChange={event => setQuery(event.target.value)} />
          <button className="btn-primary" type="submit" disabled={!query.trim()}>Search</button>
        </form>
        <p className="pdf-muted">Multiple words match on the same page. Use quotes for an exact phrase and OR for alternatives.</p>
        {results && <>
          <p role="status"><strong>{results.matches.length} matching {results.matches.length === 1 ? 'page' : 'pages'}</strong> for “{results.query}”</p>
          {!results.matches.length && <div className="pdf-empty">No matching text was found. Try a shorter phrase or another term.</div>}
          {results.matches.slice(0, 100).map(match => (
            <article key={match.page} className="pdf-result">
              <div className="pdf-file-heading">
                <strong>Page {match.page}</strong>
                <button className="btn-ghost" type="button" aria-expanded={page === match.page}
                  onClick={() => setPage(page === match.page ? null : match.page)}>{page === match.page ? 'Close page text' : 'View page text'}</button>
              </div>
              <p><Highlight text={match.snippet} terms={match.terms} /></p>
              {page === match.page && <pre className="pdf-page-text"><Highlight
                text={current.pages.find(item => item.number === page).lines.join('\n')} terms={match.terms} /></pre>}
            </article>
          ))}
          {results.matches.length > 100 && <p className="pdf-muted">Showing the first 100 matching pages. Refine the query to narrow the results.</p>}
        </>}
      </section>}
    </div>
  )
}
