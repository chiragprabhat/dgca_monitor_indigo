import { DOCUMENT_TTL_MS, MAX_PDF_BYTES, summarizeDocument } from './local-document'

const MAX_PAGES = 1500
const MAX_TEXT = 4_000_000

function pageLines(items) {
  const lines = []
  let line = ''
  let previousY
  for (const item of items) {
    if (!('str' in item)) continue
    const y = item.transform?.[5]
    if (line && y != null && previousY != null && Math.abs(y - previousY) > Math.max(2, item.height * 0.45)) {
      lines.push(line.trim())
      line = ''
    }
    line += (line && item.str ? ' ' : '') + item.str
    if (item.hasEOL) {
      lines.push(line.trim())
      line = ''
    }
    previousY = y
  }
  if (line.trim()) lines.push(line.trim())
  return lines
}

export async function readLocalPdf(file, signal, progress) {
  if (!file || !/\.pdf$/i.test(file.name) || (file.type && !['application/pdf', 'application/octet-stream'].includes(file.type))) {
    throw new Error('Select a PDF file.')
  }
  if (file.size < 5 || file.size > MAX_PDF_BYTES) throw new Error('Select a non-empty PDF up to 40 MiB.')
  if (await file.slice(0, 5).text() !== '%PDF-') throw new Error('The file content does not have a valid PDF signature.')
  signal.throwIfAborted()
  progress({ stage: 'Reading PDF in this browser', value: 0 })

  const bytes = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    const cancel = () => reader.abort()
    reader.onprogress = event => progress({ stage: 'Reading PDF in this browser', value: event.loaded / file.size })
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('The selected file could not be read.'))
    reader.onabort = () => reject(signal.reason)
    reader.onloadend = () => signal.removeEventListener('abort', cancel)
    signal.addEventListener('abort', cancel, { once: true })
    reader.readAsArrayBuffer(file)
  })
  signal.throwIfAborted()
  progress({ stage: 'Opening and validating PDF', value: null })
  const [pdfjs, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')])
  signal.throwIfAborted()
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), isEvalSupported: false, enableXfa: false, stopAtErrors: true,
    useWasm: false, useWorkerFetch: false, useSystemFonts: true
  })
  let destroyed
  const destroy = () => (destroyed ??= task.destroy().catch(() => {}))
  signal.addEventListener('abort', destroy, { once: true })
  const timeout = setTimeout(destroy, 120_000)
  try {
    const pdf = await task.promise
    if (pdf.numPages > MAX_PAGES) throw new Error('This PDF exceeds the 1,500-page processing limit.')
    const pages = []
    let total = 0
    for (let page = 1; page <= pdf.numPages; page++) {
      signal.throwIfAborted()
      const source = await pdf.getPage(page)
      const lines = pageLines((await source.getTextContent()).items)
      total += lines.reduce((sum, line) => sum + line.length, 0)
      if (total > MAX_TEXT) throw new Error('This PDF exceeds the extracted-text limit. Try a smaller excerpt.')
      pages.push({ number: page, lines })
      source.cleanup()
      progress({ stage: `Extracting text · page ${page} of ${pdf.numPages}`, value: page / pdf.numPages })
    }
    const document = { name: file.name, bytes: file.size, pages, hasText: pages.some(page => page.lines.some(line => /[\p{L}\p{N}]/u.test(line))) }
    return { ...document, summary: document.hasText ? summarizeDocument(document) : null,
      expiresAt: Date.now() + DOCUMENT_TTL_MS }
  } catch (error) {
    signal.throwIfAborted()
    if (error.message?.includes('processing limit') || error.message?.includes('extracted-text limit')) throw error
    if (destroyed) throw new Error('PDF processing timed out. Try a smaller excerpt.')
    throw new Error('This PDF could not be opened. It may be damaged or password protected.')
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', destroy)
    await destroy()
  }
}
