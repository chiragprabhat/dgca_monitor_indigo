import React, { useEffect, useId, useRef, useState } from 'react'
import { isDocumentCurrent } from '../local-document'
import { readLocalPdf } from '../local-pdf'

export function LocalPdfSummary({ document }) {
  const summary = document.summary
  const excerpts = items => <ul>{items.map(({ text, page }, index) =>
    <li key={index}>{text} <span className="pdf-reference">p. {page}</span></li>)}</ul>
  return (
    <div className="pdf-summary">
      <div className="pdf-eyebrow">Extractive summary · sourced from the PDF</div>
      {summary.title && <h4>{summary.title.text} <span className="pdf-reference">p. {summary.title.page}</span></h4>}
      {summary.overview.length > 0 && <section><strong>Executive summary</strong>{excerpts(summary.overview)}</section>}
      {summary.groups.map(group => <section key={group.label}><strong>{group.label}</strong>{excerpts(group.items)}</section>)}
      {!summary.overview.length && !summary.groups.length && <p>There is too little substantive text for a structured summary.</p>}
    </div>
  )
}

export function LocalPdf({ title, document: selected, onChange, autoSummary = false }) {
  const input = useRef(null)
  const task = useRef(null)
  const [progress, setProgress] = useState(null)
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const [summaryOpen, setSummaryOpen] = useState(autoSummary)
  const summaryId = useId()
  const document = isDocumentCurrent(selected) ? selected : null

  useEffect(() => () => task.current?.abort(), [])
  useEffect(() => {
    if (!selected) return
    const expire = () => {
      if (!isDocumentCurrent(selected)) {
        onChange(null)
        setError('This document expired after 60 minutes. Select it again to continue.')
      }
    }
    const timer = setTimeout(expire, Math.max(0, selected.expiresAt - Date.now()))
    window.addEventListener('focus', expire)
    window.addEventListener('pageshow', expire)
    window.document.addEventListener('visibilitychange', expire)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', expire)
      window.removeEventListener('pageshow', expire)
      window.document.removeEventListener('visibilitychange', expire)
    }
  }, [selected, onChange])

  const remove = () => {
    task.current?.abort()
    setProgress(null)
    setError('')
    onChange(null)
  }

  const choose = async files => {
    if (!files?.length) return
    remove()
    setSummaryOpen(autoSummary)
    if (files.length !== 1) { setError('Select one PDF at a time.'); return }
    const controller = new AbortController()
    task.current = controller
    setProgress({ stage: 'Validating PDF', value: null })
    try {
      const loaded = await readLocalPdf(files[0], controller.signal, state => {
        if (!controller.signal.aborted) setProgress(state)
      })
      if (!controller.signal.aborted) onChange(loaded)
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure.message)
    } finally {
      if (!controller.signal.aborted) setProgress(null)
    }
  }

  return (
    <div className="pdf-upload">
      <h4>{title}</h4>
      <input ref={input} type="file" accept=".pdf,application/pdf" hidden aria-label={`Select PDF for ${title}`}
        onChange={event => { void choose(event.target.files); event.target.value = '' }} />
      {!document && !progress && (
        <div className={`pdf-drop ${dragging ? 'pdf-drop-active' : ''}`}
          onDragOver={event => { event.preventDefault(); setDragging(true) }}
          onDragLeave={() => setDragging(false)}
          onDrop={event => { event.preventDefault(); setDragging(false); void choose(event.dataTransfer.files) }}>
          <span className="pdf-file-icon" aria-hidden="true">PDF</span>
          <strong>Drag and drop a PDF here</strong>
          <span>PDF only · up to 40 MiB</span>
          <button className="btn-primary" type="button" onClick={() => input.current.click()}>Browse PDF</button>
        </div>
      )}
      {progress && <div className="pdf-file-card" role="status">
        <strong>{progress.stage}</strong>
        <progress aria-label={progress.stage} max={1} value={progress.value ?? undefined} />
        <button className="btn-ghost" type="button" onClick={remove}>Cancel</button>
      </div>}
      {document && <div className="pdf-file-card">
        <div className="pdf-file-heading">
          <strong>{document.name}</strong>
          <span className={`badge ${document.hasText ? 'badge-success' : 'badge-warning'}`}>{document.hasText ? 'Ready' : 'Image-only'}</span>
        </div>
        <span className="pdf-muted">{(document.bytes / 1024 < 1024 ? (document.bytes / 1024).toFixed(1) + ' KiB' : (document.bytes / 1048576).toFixed(1) + ' MiB')} · {document.pages.length} {document.pages.length === 1 ? 'page' : 'pages'}</span>
        {!document.hasText && <p role="status">No extractable text. Scanned or image-only PDFs require OCR before search, summary or comparison.</p>}
        <div className="pdf-actions">
          {document.summary && <button className="btn-primary" type="button" aria-expanded={summaryOpen} aria-controls={summaryId}
            onClick={() => setSummaryOpen(open => !open)}>{summaryOpen ? 'Hide Summary' : 'View Summary'}</button>}
          <button className="btn-ghost" type="button" onClick={() => input.current.click()}>Replace document</button>
          <button className="btn-ghost" type="button" onClick={remove}>Remove document</button>
        </div>
      </div>}
      {error && <p role="alert" className="pdf-error">{error}</p>}
      {document?.summary && summaryOpen && <div id={summaryId}><LocalPdfSummary document={document} /></div>}
    </div>
  )
}
