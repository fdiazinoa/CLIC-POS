import type { LabelElement, LabelTemplate, PrinterDevice } from '../../types';

const DOTS_PER_MM = 8;
const MAX_WIDTH_MM = 56;
const MAX_COPIES = 99999999;
const dots = (mm: number) => Math.round(mm * DOTS_PER_MM);

export const isZebraZd411UsbLabel = (printer?: Partial<PrinterDevice>): boolean =>
  printer?.connection === 'USB' && printer.type === 'LABEL' &&
  /\bZD411[DT]?\b/i.test(printer.name || '') &&
  /\b203\s*DPI\b/i.test(printer.name || '') &&
  /\bZPL\b/i.test(printer.name || '');

const field = (value: string, prefix = ''): string => {
  const bytes = new TextEncoder().encode(value);
  // Replace ASCII controls only. UTF-8 multibyte sequences use bytes above 0x7f.
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] < 0x20 || bytes[i] === 0x7f) bytes[i] = 0x20;
  }
  const hex = Array.from(bytes, byte => '_' + byte.toString(16).padStart(2, '0').toUpperCase()).join('');
  return `^FH_^FD${prefix}${hex}^FS`;
};

const renderField = (element: LabelElement, value: string, widthMm: number, heightMm: number): string => {
  if (!value) return '';
  const x = dots(element.x);
  const y = dots(element.y);
  const width = Math.min(dots(element.width), dots(widthMm) - x);
  const height = Math.min(dots(element.height), dots(heightMm) - y);
  if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width < 1 || height < 1) {
    throw new Error('La plantilla contiene un campo fuera del área de la etiqueta Zebra.');
  }
  const position = `^FO${x},${y}`;

  if (element.type === 'BARCODE') {
    // ZPL interprets ">" as a Code 128 invocation. Escape literal data even when field-hex encoded.
    if (!/^[\x20-\x7e]+$/.test(value)) throw new Error('El código de barras de la etiqueta contiene caracteres no compatibles con Code 128.');
    const numericPairs = /^[0-9]+$/.test(value) && value.length % 2 === 0;
    const trailingDigit = /^[0-9]{5,}$/.test(value) && value.length % 2 !== 0;
    const code = numericPairs ? `>;${value}` : trailingDigit
      ? `>;${value.slice(0, -1)}>6${value.slice(-1)}` : `>:${value.replace(/>/g, '>0')}`;
    const symbols = numericPairs ? value.length / 2 : trailingDigit ? (value.length - 1) / 2 + 2 : value.length;
    const minimumWidth = symbols * 11 + 55; // Start, checksum, stop and quiet zones.
    const moduleWidth = Math.min(2, Math.floor(width / minimumWidth));
    if (!moduleWidth) throw new Error('El código de barras no cabe en la plantilla Zebra seleccionada.');
    return `^FO${x + 10 * moduleWidth},${y}^BY${moduleWidth}^BCN,${height},N,N,N${field(code)}`;
  }
  if (element.type === 'QR') {
    // Conservative byte-mode capacities for QR versions 1–6 at correction L.
    const byteCount = new TextEncoder().encode(value).length;
    const version = [16, 31, 52, 77, 105, 133].findIndex(capacity => byteCount <= capacity) + 1;
    if (!version) throw new Error('El contenido QR es demasiado largo para esta etiqueta Zebra.');
    const modulesWithQuietZone = 17 + 4 * version + 8;
    const magnification = Math.min(4, Math.floor(Math.min(width, height) / modulesWithQuietZone));
    if (magnification < 1) throw new Error('El código QR no cabe en la plantilla Zebra seleccionada.');
    return `${position}^BQN,2,${magnification}${field(value, 'LA,')}`;
  }
  // Template font sizes are CSS pixels at 96 dpi.
  const fontHeight = Math.min(height, Math.max(1, Math.round((element.fontSize || 10) * 203 / 96)));
  return `${position}^A0N,${fontHeight},0^FB${width},1,0,L,0${field(value)}`;
};

export const buildZebraZd411LabelPayload = <RecordType extends { copies: number }>(
  template: LabelTemplate,
  records: ReadonlyArray<RecordType>,
  readField: (element: LabelElement, record: RecordType) => string,
): string => {
  const { widthMm, heightMm } = template;
  if (![widthMm, heightMm].every(Number.isFinite) || dots(widthMm) < 1 || dots(heightMm) < 1 || widthMm > MAX_WIDTH_MM || heightMm > 991) {
    throw new Error('La Zebra ZD411 de 203 dpi admite plantillas de hasta 56 mm de ancho y 991 mm de largo.');
  }
  const zpl = records.map(record => {
    if (!Number.isSafeInteger(record.copies) || record.copies < 1 || record.copies > MAX_COPIES) {
      throw new Error('Cantidad de etiquetas Zebra inválida.');
    }
    const fields = template.elements.map(element => renderField(element, readField(element, record), widthMm, heightMm)).join('');
    return `^XA^CI28^PW${dots(widthMm)}^LL${dots(heightMm)}^LH0,0${fields}^PQ${record.copies}^XZ`;
  }).join('\n');
  return btoa(zpl);
};

export const buildZebraZd411HardwareTestPayload = (): string => buildZebraZd411LabelPayload({
  id: 'zebra-zd411-usb-test',
  name: 'Prueba Zebra',
  category: 'ARTICLE',
  widthMm: 40,
  heightMm: 25,
  elements: [{ id: 'title', type: 'TEXT', x: 3, y: 4, width: 34, height: 12, dataSource: 'CUSTOM_TEXT', content: 'Prueba CLIC POS', fontSize: 13 }],
}, [{ copies: 1 }], element => element.content);
