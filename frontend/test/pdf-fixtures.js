const escapePdf = text => text.replace(/[()\\]/g, '\\$&')

export function fixturePdf(pages) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]
  for (const lines of pages) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`)
    const content = lines
      ? 'BT /F1 11 Tf 14 TL 48 744 Td ' + lines.map(text => `(${escapePdf(text)}) Tj T*`).join('\n') + ' ET'
      : '0.2 g 48 640 240 28 re f'
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`)
  }
  let file = '%PDF-1.4\n'
  const offsets = [0]
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(file))
    file += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = Buffer.byteLength(file)
  file += `xref\n0 ${offsets.length}\n0000000000 65535 f \n` +
    offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(file)
}

export const original = [
  ['FLIGHT OPERATIONS REPORTING STANDARD',
    'Section A: Reporting',
    '1. Operators must submit occurrence reports within 30 days.',
    '2. The maximum operating weight is 1,800 kg.',
    '3. This standard is effective from 1 January 2027.',
    '4. Operators must retain a signed paper checklist.',
    'Page 1 of 2'],
  ['Section B: Records',
    '5. The purpose is to keep operational records available for review.',
    '6. Supervisors must keep an electronic incident register.',
    'Page 2 of 2']
]
export const revised = [
  ['FLIGHT OPERATIONS REPORTING STANDARD',
    'Section B: Records',
    '5. The purpose is to keep operational records available for review.',
    '6. Supervisors must keep an electronic incident register.',
    '7. Operators must include a risk assessment with each report.',
    'Page 1 of 2'],
  ['Section A: Reporting',
    '1. Operators must submit occurrence reports within 15 days.',
    '2. The maximum operating weight is 1,600 kg.',
    '3. This standard is effective from 15 January 2027.',
    'Page 2 of 2']
]

export const textDocument = pages => ({ pages: pages.map((lines, index) => ({ lines, number: index + 1 })) })
