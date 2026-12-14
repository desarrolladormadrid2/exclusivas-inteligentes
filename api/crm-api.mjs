import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRemoteDatabaseSync } from "../remote-db-sync.mjs";
import { calculateInvoiceTotals } from "./invoice-totals.mjs";
import { extractSupplierPurchaseOrder } from "./ocr-purchase-order.mjs";
import { createCommercialDocumentPdf as renderCommercialDocumentPdf, createSupplierPurchasePdf } from "./document-pdf.mjs";
const APP_VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "desconocida");
  } catch {
    return "desconocida";
  }
})();
const dir = join(process.cwd(), "data");
const envPath = join(process.cwd(), ".env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].trim();
  }
}
function cloudinaryReady() {
  return Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
}
function parseWeeklyClosedDay(value) {
  const normalized = String(value ?? "").trim().toLocaleLowerCase();
  if (/^[0-6]$/.test(normalized)) return Number(normalized);
  const names = { lunes: 1, martes: 2, miércoles: 3, miercoles: 3, jueves: 4, viernes: 5, sábado: 6, sabado: 6, domingo: 0 };
  return Object.prototype.hasOwnProperty.call(names, normalized) ? names[normalized] : null;
}
function dateInputFromLocalDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
function nextOrderWorkingDate(closedDay) {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + 1);
  const closedWeekday = parseWeeklyClosedDay(closedDay);
  while (closedWeekday !== null && date.getDay() === closedWeekday) date.setDate(date.getDate() + 1);
  return dateInputFromLocalDate(date);
}
function slugifyProductName(value) {
  return String(value || "producto")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "producto";
}

function synchronizeProductPricing(input, previous = null, isCreate = false) {
  const number = (value) => {
    const parsed = Number(String(value ?? "").replace(",", "."));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const changed = (field) => isCreate
    ? input[field] !== undefined && String(input[field] ?? "").trim() !== ""
    : input[field] !== undefined && String(input[field] ?? "") !== String(previous?.[field] ?? "");
  const cost = number(input.cost_price ?? previous?.cost_price);
  let price = number(input.unit_price ?? previous?.unit_price);
  let markup = number(input.markup_percent ?? previous?.markup_percent);
  let margin = number(input.margin_percent ?? previous?.margin_percent);

  if (changed("unit_price") && !changed("markup_percent") && !changed("cost_price")) {
    price = Number(price.toFixed(2));
    markup = cost > 0 ? (price / cost - 1) * 100 : 0;
    margin = price > 0 ? (price - cost) / price * 100 : 0;
  } else if (changed("margin_percent") && !changed("markup_percent") && !changed("cost_price")) {
    price = cost > 0 && margin < 100 ? Number((cost / (1 - margin / 100)).toFixed(2)) : 0;
    markup = cost > 0 ? (price / cost - 1) * 100 : 0;
    margin = price > 0 ? (price - cost) / price * 100 : 0;
  } else if (input.markup_percent !== undefined || input.cost_price !== undefined) {
    price = Number((cost * (1 + markup / 100)).toFixed(2));
    margin = price > 0 ? (price - cost) / price * 100 : 0;
  }

  input.unit_price = Number(price.toFixed(2));
  input.markup_percent = Number(markup.toFixed(2));
  input.margin_percent = Number(margin.toFixed(2));
  input.real_cost = Number((cost + number(input.freight_cost ?? previous?.freight_cost) + number(input.handling_cost ?? previous?.handling_cost)).toFixed(2));
}
function minimumSalePrice(product) {
  const minimumMargin = Math.max(0, Math.min(99.99, Number(product?.min_margin_percent || 0)));
  const realCost = Number(product?.real_cost || product?.cost_price || 0);
  return minimumMargin > 0 && realCost > 0 ? realCost / (1 - minimumMargin / 100) : 0;
}
function validateOrderLineMargin(line, product) {
  const floor = minimumSalePrice(product);
  const netUnitPrice = Number(line.unit_price || 0) * (1 - Number(line.discount || 0) / 100);
  if (floor > 0 && netUnitPrice + 0.000001 < floor) {
    return `${product.name}: el precio neto mínimo es ${floor.toFixed(2)} € por unidad para respetar el margen mínimo del ${Number(product.min_margin_percent).toLocaleString("es-ES")}%`;
  }
  return "";
}
function parseImageDataUrl(value) {
  const match = String(value || "").match(/^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i);
  if (!match) return null;
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > 8 * 1024 * 1024) return null;
  return { mime: match[1].toLowerCase(), buffer };
}
function cloudinaryTransform(url, transformation) {
  return String(url || "").replace("/image/upload/", `/image/upload/${transformation}/`);
}
async function uploadProductImage(dataUrl, productId, productName) {
  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed || !cloudinaryReady()) return null;
  const cloud = String(process.env.CLOUDINARY_CLOUD_NAME).trim();
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = "exclusivas-inteligentes/productos";
  const publicId = `producto-${Number(productId)}-${slugifyProductName(productName)}`;
  const signed = { folder, overwrite: "true", public_id: publicId, timestamp };
  const signatureBase = Object.keys(signed).sort().map((key) => `${key}=${signed[key]}`).join("&");
  const signature = createHash("sha1").update(`${signatureBase}${process.env.CLOUDINARY_API_SECRET}`).digest("hex");
  const form = new FormData();
  form.append("file", new Blob([parsed.buffer], { type: parsed.mime }), `${publicId}.${parsed.mime.split("/")[1] || "jpg"}`);
  form.append("api_key", String(process.env.CLOUDINARY_API_KEY).trim());
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("public_id", publicId);
  form.append("signature", signature);
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloud)}/image/upload`, { method: "POST", body: form });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.secure_url) throw new Error(body?.error?.message || "No se pudo subir la imagen a Cloudinary");
  return {
    photo_url: body.secure_url,
    photo_public_id: body.public_id || publicId,
    photo_thumbnail_url: cloudinaryTransform(body.secure_url, "c_fill,w_320,h_320,f_auto,q_auto"),
    photo_web_url: cloudinaryTransform(body.secure_url, "c_limit,w_1600,f_auto,q_auto"),
    photo_bytes: Number(body.bytes || parsed.buffer.length),
    photo_width: Number(body.width || 0),
    photo_height: Number(body.height || 0),
    photo_format: String(body.format || ""),
  };
}
async function uploadReceiptAttachment(dataUrl, receiptCode, incidentKey, index) {
  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed || !cloudinaryReady()) return null;
  const cloud = String(process.env.CLOUDINARY_CLOUD_NAME).trim();
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = "exclusivas-inteligentes/incidencias-entradas";
  const publicId = `${slugifyProductName(receiptCode)}-${slugifyProductName(incidentKey)}-${index + 1}-${randomBytes(4).toString("hex")}`;
  const signed = { folder, public_id: publicId, timestamp };
  const signatureBase = Object.keys(signed).sort().map((key) => `${key}=${signed[key]}`).join("&");
  const signature = createHash("sha1").update(`${signatureBase}${process.env.CLOUDINARY_API_SECRET}`).digest("hex");
  const form = new FormData();
  form.append("file", new Blob([parsed.buffer], { type: parsed.mime }), `${publicId}.${parsed.mime.split("/")[1] || "jpg"}`);
  form.append("api_key", String(process.env.CLOUDINARY_API_KEY).trim());
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("public_id", publicId);
  form.append("signature", signature);
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloud)}/image/upload`, { method: "POST", body: form });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.secure_url) throw new Error(body?.error?.message || "No se pudo subir el adjunto a Cloudinary");
  return {
    name: `${receiptCode} · ${incidentKey} · ${index + 1}`,
    url: body.secure_url,
    thumbnail_url: cloudinaryTransform(body.secure_url, "c_fill,w_320,h_240,f_auto,q_auto"),
    public_id: body.public_id || publicId,
    bytes: Number(body.bytes || parsed.buffer.length),
    format: String(body.format || parsed.mime.split("/")[1] || ""),
  };
}
async function uploadDeliveryProofAttachment(dataUrl, shipmentCode, index) {
  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed || !cloudinaryReady()) return null;
  const cloud = String(process.env.CLOUDINARY_CLOUD_NAME).trim();
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = "exclusivas-inteligentes/entregas";
  const publicId = `${slugifyProductName(shipmentCode)}-${index + 1}-${randomBytes(4).toString("hex")}`;
  const signed = { folder, public_id: publicId, timestamp };
  const signatureBase = Object.keys(signed).sort().map((key) => `${key}=${signed[key]}`).join("&");
  const signature = createHash("sha1").update(`${signatureBase}${process.env.CLOUDINARY_API_SECRET}`).digest("hex");
  const form = new FormData();
  form.append("file", new Blob([parsed.buffer], { type: parsed.mime }), `${publicId}.${parsed.mime.split("/")[1] || "jpg"}`);
  form.append("api_key", String(process.env.CLOUDINARY_API_KEY).trim());
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("public_id", publicId);
  form.append("signature", signature);
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloud)}/image/upload`, { method: "POST", body: form });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.secure_url) throw new Error(body?.error?.message || "No se pudo subir la fotografía de entrega");
  return { name: `${shipmentCode}-${index + 1}`, mime: parsed.mime, url: body.secure_url, thumbnail_url: cloudinaryTransform(body.secure_url, "c_fill,w_360,h_240,f_auto,q_auto") };
}
function pdfSafeText(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, "?");
}
function createInvoicePdf(invoice) {
  return renderCommercialDocumentPdf(invoice || {}, "invoice");
}
function createPurchaseOrderPdf(order, lines) {
  return createSupplierPurchasePdf(order || {}, lines);
}
function invoiceRouteAssignments(invoice) {
  const orderIds = [...new Set([
    Number(invoice?.order_id || 0),
    ...db.prepare("SELECT order_id FROM invoice_orders WHERE invoice_id=?").all(Number(invoice?.id || 0)).map((row) => Number(row.order_id || 0)),
  ].filter((id) => Number.isInteger(id) && id > 0))];
  if (!orderIds.length) return [];
  const marks = orderIds.map(() => "?").join(",");
  return db.prepare(`SELECT DISTINCT dr.code route_code,dr.vehicle,dr.driver,v.name vehicle_name,v.plate vehicle_plate
    FROM delivery_route_stops drs
    JOIN shipments s ON s.id=drs.shipment_id
    JOIN delivery_routes dr ON dr.id=drs.route_id
    LEFT JOIN vehicles v ON v.id=dr.vehicle_id
    WHERE s.order_id IN (${marks}) AND CAST(COALESCE(drs.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(dr.deleted,0) AS INTEGER)=0
    ORDER BY dr.id DESC`).all(...orderIds).map((row) => ({
      route_code: row.route_code || "",
      driver: row.driver || "",
      vehicle_label: row.vehicle_plate || row.vehicle || row.vehicle_name || "Sin camión",
    }));
}
function invoicePdfData(invoiceId) {
  const invoice = db.prepare(`SELECT i.*,
    COALESCE(NULLIF(TRIM(i.client_name_snapshot),''),c.name) client_name,
    COALESCE(NULLIF(TRIM(i.client_legal_name_snapshot),''),c.legal_name) client_legal_name,
    COALESCE(NULLIF(TRIM(i.client_tax_id_snapshot),''),c.tax_id) client_tax_id,
    COALESCE(NULLIF(TRIM(i.client_billing_address_snapshot),''),NULLIF(TRIM(c.billing_address),''),c.address) client_address,
    COALESCE(NULLIF(TRIM(i.client_billing_city_snapshot),''),NULLIF(TRIM(c.billing_city),''),c.city) client_city,
    COALESCE(NULLIF(TRIM(i.client_email_snapshot),''),c.email) client_email,
    COALESCE(NULLIF(TRIM(i.client_phone_snapshot),''),c.phone) client_phone,c.external_code client_code,
    c.payment_terms_code invoice_payment_terms,c.payment_method_code invoice_payment_method
    FROM invoices i LEFT JOIN clients c ON c.id=i.client_id
    WHERE i.id=? AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0`).get(Number(invoiceId));
  if (!invoice) return null;
  const lines = db.prepare("SELECT il.*,p.name product_name,p.sku FROM invoice_lines il LEFT JOIN products p ON p.id=il.product_id WHERE il.invoice_id=? ORDER BY il.id").all(Number(invoiceId));
  return { ...invoice, lines, route_assignments: invoiceRouteAssignments(invoice) };
}
async function uploadInvoicePdf(buffer, invoice) {
  if (!cloudinaryReady()) return null;
  const cloud = String(process.env.CLOUDINARY_CLOUD_NAME).trim();
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = "exclusivas-inteligentes/facturas";
  const publicId = `factura-${Number(invoice.id)}-${slugifyProductName(invoice.code || "documento")}.pdf`;
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: "application/pdf" }), publicId);
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("public_id", publicId);
  form.append("overwrite", "true");
  const credentials = Buffer.from(`${String(process.env.CLOUDINARY_API_KEY).trim()}:${String(process.env.CLOUDINARY_API_SECRET).trim()}`).toString("base64");
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloud)}/raw/upload`, { method: "POST", headers: { Authorization: `Basic ${credentials}` }, body: form });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.secure_url) throw new Error(body?.error?.message || "No se pudo subir la factura a Cloudinary");
  return { public_id: body.public_id || publicId, secure_url: body.secure_url, bytes: Number(body.bytes || buffer.length) };
}
async function ensureInvoicePdf(invoiceId, actor = "Sistema", force = false) {
  const current = invoicePdfData(invoiceId);
  if (!current) throw new Error("Factura no encontrada");
  if (!force && current.pdf_status === "Generado" && current.pdf_generated_at && current.share_token) return current;
  const pdf = createInvoicePdf(current);
  const uploaded = await uploadInvoicePdf(pdf, current);
  const now = new Date().toISOString();
  const shareToken = current.share_token || randomBytes(24).toString("hex");
  const status = uploaded ? "Generado" : "Generado local · Cloudinary no configurado";
  db.prepare("UPDATE invoices SET pdf_public_id=?,pdf_url=?,pdf_bytes=?,pdf_sha256=?,pdf_generated_at=?,pdf_status=?,share_token=?,updated_at=? WHERE id=?").run(uploaded?.public_id || current.pdf_public_id || null, uploaded?.secure_url || current.pdf_url || null, uploaded?.bytes || pdf.length, createHash("sha256").update(pdf).digest("hex"), now, status, shareToken, now, Number(invoiceId));
  recordAudit(actor, "POST", `invoices/${Number(invoiceId)}/pdf`, "Generar PDF de factura", JSON.stringify({ invoice_id: Number(invoiceId), code: current.code, storage: uploaded ? "Cloudinary" : "local" }));
  invalidateReadCache("invoices");
  return { ...current, pdf_public_id: uploaded?.public_id || current.pdf_public_id || null, pdf_url: uploaded?.secure_url || current.pdf_url || null, pdf_bytes: uploaded?.bytes || pdf.length, pdf_sha256: createHash("sha256").update(pdf).digest("hex"), pdf_generated_at: now, pdf_status: status, share_token: shareToken, _pdf: pdf };
}
function orderInvoice(orderId) {
  return db.prepare("SELECT i.* FROM invoices i WHERE CAST(COALESCE(i.deleted,0) AS INTEGER)=0 AND COALESCE(i.status,'')<>'Anulada' AND (i.order_id=? OR EXISTS(SELECT 1 FROM invoice_orders io WHERE io.invoice_id=i.id AND io.order_id=?)) ORDER BY i.id DESC LIMIT 1").get(Number(orderId), Number(orderId));
}
function invoiceSnapshotData({ clientId = null, order = null, orders = [] } = {}) {
  const orderRows = (Array.isArray(orders) ? orders : []).filter(Boolean);
  if (order && !orderRows.some((row) => Number(row.id) === Number(order.id))) orderRows.unshift(order);
  const primaryOrder = orderRows[0] || null;
  const resolvedClientId = Number(clientId || primaryOrder?.client_id || 0) || null;
  const client = resolvedClientId
    ? db.prepare("SELECT id,name,legal_name,tax_id,address,city,billing_address,billing_city,email,phone,payment_method_code,payment_terms_code,equivalence_surcharge_enabled FROM clients WHERE id=?").get(resolvedClientId)
    : null;
  const deliveries = orderRows.map((row) => {
    const point = row.collection_point_id
      ? db.prepare("SELECT address,city FROM collection_points WHERE id=?").get(Number(row.collection_point_id))
      : null;
    return {
      order_id: Number(row.id || 0) || null,
      address: String(row.address || point?.address || client?.address || "").trim(),
      city: String(row.delivery_city || point?.city || client?.city || "").trim(),
    };
  }).filter((row) => row.address || row.city);
  const delivery = deliveries[0] || { address: "", city: "" };
  const snapshot = {
    client_id: resolvedClientId,
    name: String(client?.name || "").trim(),
    legal_name: String(client?.legal_name || "").trim(),
    tax_id: String(client?.tax_id || "").trim(),
    billing_address: String(client?.billing_address || client?.address || "").trim(),
    billing_city: String(client?.billing_city || client?.city || "").trim(),
    email: String(client?.email || "").trim(),
    phone: String(client?.phone || "").trim(),
    payment_method: String(client?.payment_method_code || "").trim(),
    payment_terms: String(client?.payment_terms_code || "").trim(),
    equivalence_surcharge_enabled: Boolean(Number(client?.equivalence_surcharge_enabled || 0)),
    deliveries,
  };
  return {
    client_name_snapshot: snapshot.name || null,
    client_legal_name_snapshot: snapshot.legal_name || null,
    client_tax_id_snapshot: snapshot.tax_id || null,
    client_billing_address_snapshot: snapshot.billing_address || null,
    client_billing_city_snapshot: snapshot.billing_city || null,
    client_delivery_address_snapshot: delivery.address || null,
    client_delivery_city_snapshot: delivery.city || null,
    client_email_snapshot: snapshot.email || null,
    client_phone_snapshot: snapshot.phone || null,
    equivalence_surcharge_enabled: snapshot.equivalence_surcharge_enabled ? 1 : 0,
    customer_snapshot_json: JSON.stringify(snapshot),
  };
}
function recalculateInvoiceTax(invoiceId, actor = "Sistema") {
  const id = Number(invoiceId || 0);
  if (!id) return null;
  const invoice = db.prepare("SELECT i.*,c.equivalence_surcharge_enabled client_equivalence_surcharge_enabled FROM invoices i LEFT JOIN clients c ON c.id=i.client_id WHERE i.id=? AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0").get(id);
  if (!invoice) return null;
  const gtrEnabled = Number(invoice.gtr_enabled ?? 1) !== 0;
  if (gtrEnabled && !["Proforma", "Anulada"].includes(String(invoice.status || ""))) appendGtrInvoiceLine(id);
  else if (!gtrEnabled) {
    db.prepare("DELETE FROM invoice_lines WHERE invoice_id=? AND (line_type='GTR' OR product_id=(SELECT id FROM products WHERE sku='GTR-SERVICIO' LIMIT 1))").run(id);
    invalidateReadCache("invoice_lines");
  }
  const activeLineFilter = hasColumn("invoice_lines", "deleted") ? " AND CAST(COALESCE(deleted,0) AS INTEGER)=0" : "";
  const lines = db.prepare(`SELECT * FROM invoice_lines WHERE invoice_id=?${activeLineFilter} ORDER BY id`).all(id);
  if (!lines.length) return invoice;
  const enabled = Boolean(Number(invoice.equivalence_surcharge_enabled ?? invoice.client_equivalence_surcharge_enabled ?? 0));
  const totals = calculateInvoiceTotals(lines, enabled);
  const updateLine = db.prepare("UPDATE invoice_lines SET amount=?,equivalence_surcharge_percent=?,equivalence_surcharge_amount=? WHERE id=?");
  for (const line of totals.lines) updateLine.run(Number(line.amount || 0), Number(line.equivalence_surcharge_percent || 0), Number(line.equivalence_surcharge_amount || 0), Number(line.id));
  const now = new Date().toISOString();
  db.prepare("UPDATE invoices SET amount=?,base_amount=?,vat_amount=?,equivalence_surcharge_enabled=?,equivalence_surcharge_amount=?,equivalence_surcharge_breakdown=?,updated_at=? WHERE id=?").run(totals.total_amount, totals.base_amount, totals.vat_amount, enabled ? 1 : 0, totals.equivalence_surcharge_amount, JSON.stringify(totals.equivalence_surcharge_breakdown), now, id);
  recordAudit(actor, "SYSTEM", `invoices/${id}/taxes`, "Recalcular IVA y recargo de equivalencia", JSON.stringify({ invoice_id: id, ...totals, equivalence_surcharge_enabled: enabled }));
  invalidateReadCache("invoices");
  return { ...invoice, ...totals, amount: totals.total_amount, equivalence_surcharge_enabled: enabled ? 1 : 0 };
}
function recalculateInvoicePaymentStatus(invoiceId, actor = "Sistema") {
  const id = Number(invoiceId || 0);
  if (!id) return null;
  const invoice = db.prepare("SELECT id,amount,status,due_date,updated_at FROM invoices WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(id);
  if (!invoice || String(invoice.status || "") === "Anulada") return invoice || null;
  const paid = Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM payments WHERE invoice_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(status,'Aplicado')<>'Anulado' AND voided_at IS NULL").get(id)?.total || 0);
  const total = Math.max(0, Number(invoice.amount || 0));
  const today = new Date().toISOString().slice(0, 10);
  const dueDate = String(invoice.due_date || "").slice(0, 10);
  const nextStatus = paid > 0 && paid + 0.01 < total
    ? "Parcial"
    : total > 0 && paid + 0.01 >= total
      ? "Cobrada"
      : dueDate && dueDate < today
        ? "Vencida"
        : "Pendiente";
  if (String(invoice.status || "") !== nextStatus) {
    const now = new Date().toISOString();
    db.prepare("UPDATE invoices SET status=?,updated_at=? WHERE id=?").run(nextStatus, now, id);
    recordAudit(actor, "SYSTEM", `invoices/${id}/payment-status`, "Recalcular estado de cobro", JSON.stringify({ invoice_id: id, previous_status: invoice.status || "Pendiente", status: nextStatus, paid, total }));
  }
  syncOrderStatusFromInvoice(id);
  return { ...invoice, status: nextStatus, paid_amount: Number(paid.toFixed(2)), outstanding_amount: Number(Math.max(0, total - paid).toFixed(2)) };
}
function syncOrderStatusFromInvoice(invoiceId) {
  const invoice = db.prepare("SELECT id,order_id,amount,status FROM invoices WHERE id=?").get(Number(invoiceId));
  if (!invoice) return [];
  const orderIds = new Set();
  if (invoice.order_id) orderIds.add(Number(invoice.order_id));
  db.prepare("SELECT order_id FROM invoice_orders WHERE invoice_id=?").all(Number(invoiceId)).forEach((row) => orderIds.add(Number(row.order_id)));
  const nextStatus = String(invoice.status || "") === "Cobrada" ? "Facturado y cobrado" : String(invoice.status || "") === "Anulada" ? "Pendiente" : "Facturado";
  const now = new Date().toISOString();
  for (const orderId of orderIds) if (orderId) db.prepare("UPDATE orders SET status=?,updated_at=? WHERE id=?").run(nextStatus, now, orderId);
  invalidateReadCache("orders");
  return [...orderIds].filter(Boolean);
}
function ensureOrderInvoice(orderId, actor = "Sistema") {
  const order = db.prepare("SELECT * FROM orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(orderId));
  if (!order) throw new Error("Pedido no encontrado");
  const existing = orderInvoice(order.id);
  if (existing) {
    syncOrderStatusFromInvoice(existing.id);
    return existing;
  }
  const now = new Date().toISOString();
  const code = `FAC-${new Date().getFullYear()}-${String(Date.now()).slice(-7)}-${String(order.id).padStart(4, "0")}`;
  const snapshot = invoiceSnapshotData({ clientId: order.client_id, order });
  const created = db.prepare("INSERT INTO invoices(code,order_id,client_id,amount,status,issue_date,created_at,updated_at,client_name_snapshot,client_legal_name_snapshot,client_tax_id_snapshot,client_billing_address_snapshot,client_billing_city_snapshot,client_delivery_address_snapshot,client_delivery_city_snapshot,client_email_snapshot,client_phone_snapshot,equivalence_surcharge_enabled,customer_snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, Number(order.id), order.client_id || null, Number(order.amount || 0), "Pendiente", now.slice(0, 10), now, now, snapshot.client_name_snapshot, snapshot.client_legal_name_snapshot, snapshot.client_tax_id_snapshot, snapshot.client_billing_address_snapshot, snapshot.client_billing_city_snapshot, snapshot.client_delivery_address_snapshot, snapshot.client_delivery_city_snapshot, snapshot.client_email_snapshot, snapshot.client_phone_snapshot, snapshot.equivalence_surcharge_enabled, snapshot.customer_snapshot_json);
  const invoiceId = Number(created.lastInsertRowid);
  db.prepare("INSERT INTO invoice_lines(invoice_id,product_id,quantity,unit_price,discount,vat,amount) SELECT ?,product_id,quantity,unit_price,discount,vat,amount FROM order_lines WHERE order_id=?").run(invoiceId, Number(order.id));
  const hasLines = db.prepare("SELECT 1 FROM invoice_lines WHERE invoice_id=? LIMIT 1").get(invoiceId);
  if (!hasLines && order.product_id && Number(order.quantity || 0) > 0) db.prepare("INSERT INTO invoice_lines(invoice_id,product_id,quantity,unit_price,discount,vat,amount) VALUES(?,?,?,?,?,?,?)").run(invoiceId, Number(order.product_id), Number(order.quantity), Number(order.unit_price || 0), Number(order.discount || 0), Number(order.vat || 21), Number(order.amount || 0));
  appendGtrInvoiceLine(invoiceId);
  recalculateInvoiceTax(invoiceId, actor);
  db.prepare("INSERT INTO invoice_orders(invoice_id,order_id) VALUES(?,?)").run(invoiceId, Number(order.id));
  db.prepare("UPDATE orders SET status='Facturado',updated_at=? WHERE id=?").run(now, Number(order.id));
  recordAudit(actor, "POST", `orders/${Number(order.id)}/convert-invoice`, "Generar factura al cargar", JSON.stringify({ order_id: Number(order.id), invoice_id: invoiceId, code }));
  invalidateReadCache("invoice_lines");
  invalidateReadCache("invoices");
  invalidateReadCache("orders");
  return db.prepare("SELECT * FROM invoices WHERE id=?").get(invoiceId);
}
function markInvoicePdfStale(invoiceId) {
  if (!invoiceId || !hasColumn("invoices", "pdf_status")) return;
  db.prepare("UPDATE invoices SET pdf_status='Pendiente de regenerar',updated_at=? WHERE id=?").run(new Date().toISOString(), Number(invoiceId));
  invalidateReadCache("invoices");
}
function ensureGtrServiceProduct() {
  const existing = db.prepare("SELECT id FROM products WHERE sku='GTR-SERVICIO' AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get();
  if (existing) {
    db.prepare("UPDATE products SET active=0,product_status='Servicio',stock=0,stock_reserved=0 WHERE id=?").run(Number(existing.id));
    return Number(existing.id);
  }
  const now = new Date().toISOString();
  const created = db.prepare("INSERT INTO products(name,sku,description,unit,unit_price,cost_price,vat,accounting_product_group,accounting_vat_group,inventory_register_group,product_status,active,preorder,stock,stock_reserved,stock_min,stock_target,stock_safety,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("Gestión de Tratamiento de Residuos (GTR)", "GTR-SERVICIO", "Servicio asociado de gestión de tratamiento de residuos.", "servicio", 1.17, 0, 21, "Servicios", "21%", "Servicios", "Servicio", 0, 0, 0, 0, 0, 0, 0, now, "Sistema");
  recordAudit("Sistema", "POST", `products/${Number(created.lastInsertRowid)}`, "Crear servicio GTR", "Concepto GTR · 1,17 € · IVA 21% · cuenta 70500000");
  return Number(created.lastInsertRowid);
}
function appendGtrDeliveryLine(deliveryNoteId) {
  const productId = ensureGtrServiceProduct();
  const existing = db.prepare("SELECT id FROM delivery_note_lines WHERE delivery_note_id=? AND (line_type='GTR' OR product_id=?) LIMIT 1").get(Number(deliveryNoteId), productId);
  if (existing) return;
  db.prepare("INSERT INTO delivery_note_lines(delivery_note_id,product_id,quantity,description,unit_price,vat,amount,line_type,accounting_account) VALUES(?,?,?,?,?,?,?,?,?)").run(Number(deliveryNoteId), productId, 1, "Gestión de Tratamiento de Residuos (GTR)", 1.17, 21, 1.17, "GTR", "70500000");
}
function removeGtrDeliveryLines(deliveryNoteId) {
  db.prepare("DELETE FROM delivery_note_lines WHERE delivery_note_id=? AND (line_type='GTR' OR product_id=(SELECT id FROM products WHERE sku='GTR-SERVICIO' LIMIT 1))").run(Number(deliveryNoteId));
}
function ensureOrderDeliveryNote(orderId) {
  const id = Number(orderId || 0);
  const order = id ? db.prepare("SELECT o.*,c.name client_name FROM orders o LEFT JOIN clients c ON c.id=o.client_id WHERE o.id=? AND CAST(COALESCE(o.deleted,0) AS INTEGER)=0").get(id) : null;
  if (!order || !Number(order.client_id || 0) || !String(order.client_name || "").trim()) return null;
  const orderLineFilter = hasColumn("order_lines", "deleted") ? " AND CAST(COALESCE(deleted,0) AS INTEGER)=0" : "";
  const aliasedOrderLineFilter = hasColumn("order_lines", "deleted") ? " AND CAST(COALESCE(ol.deleted,0) AS INTEGER)=0" : "";
  const lines = db.prepare(`SELECT * FROM order_lines WHERE order_id=?${orderLineFilter} ORDER BY id`).all(id);
  const hasAnyOrderLine = Boolean(db.prepare("SELECT 1 FROM order_lines WHERE order_id=? LIMIT 1").get(id));
  const hasLegacyLine = !hasAnyOrderLine && Number(order.product_id || 0) > 0 && Number(order.quantity || 0) > 0;
  if (!lines.length && !hasLegacyLine) {
    const emptyNote = db.prepare("SELECT * FROM delivery_notes WHERE order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(id);
    if (emptyNote) {
      const billed = db.prepare("SELECT i.id FROM invoices i WHERE CAST(COALESCE(i.deleted,0) AS INTEGER)=0 AND COALESCE(i.status,'')<>'Anulada' AND (i.delivery_note_id=? OR EXISTS(SELECT 1 FROM invoice_delivery_notes idn WHERE idn.invoice_id=i.id AND idn.delivery_note_id=?) OR EXISTS(SELECT 1 FROM invoice_orders io WHERE io.invoice_id=i.id AND io.order_id=?)) LIMIT 1").get(Number(emptyNote.id), Number(emptyNote.id), id);
      if (!billed) {
        const now = new Date().toISOString();
        db.prepare("UPDATE delivery_notes SET deleted=1,deleted_at=?,deleted_by='Sistema',updated_at=? WHERE id=?").run(now, now, Number(emptyNote.id));
        db.prepare("DELETE FROM delivery_note_lines WHERE delivery_note_id=?").run(Number(emptyNote.id));
        invalidateReadCache("delivery_notes");
      }
    }
    return null;
  }
  let note = db.prepare("SELECT * FROM delivery_notes WHERE order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(id);
  if (note) {
    const billed = db.prepare("SELECT i.id FROM invoices i WHERE CAST(COALESCE(i.deleted,0) AS INTEGER)=0 AND COALESCE(i.status,'')<>'Anulada' AND (i.delivery_note_id=? OR EXISTS(SELECT 1 FROM invoice_delivery_notes idn WHERE idn.invoice_id=i.id AND idn.delivery_note_id=?) OR EXISTS(SELECT 1 FROM invoice_orders io WHERE io.invoice_id=i.id AND io.order_id=?)) LIMIT 1").get(Number(note.id), Number(note.id), id);
    if (billed) return { id: Number(note.id), code: note.code, invoice_id: Number(billed.id) };
    db.prepare("UPDATE delivery_notes SET client_id=?,client_name_snapshot=?,delivery_date=?,updated_at=? WHERE id=?").run(Number(order.client_id), order.client_name, order.delivery_date || order.shipping_date || null, new Date().toISOString(), Number(note.id));
    db.prepare("DELETE FROM delivery_note_lines WHERE delivery_note_id=?").run(Number(note.id));
  } else {
    const now = new Date().toISOString();
    const code = `ALB-${new Date().getFullYear()}-${String(Date.now()).slice(-7)}`;
    const created = db.prepare("INSERT INTO delivery_notes(code,order_id,client_id,status,client_name_snapshot,delivery_date,created_at,updated_at) VALUES(?,?,?,'Pendiente',?,?,?,?)").run(code, id, Number(order.client_id), order.client_name, order.delivery_date || order.shipping_date || null, now, now);
    note = { id: Number(created.lastInsertRowid), code, gtr_enabled: 1 };
  }
  const noteId = Number(note.id);
  if (lines.length) {
    db.prepare("INSERT INTO delivery_note_lines(delivery_note_id,product_id,quantity,product_name_snapshot,unit_price,vat,amount) SELECT ?,ol.product_id,ol.quantity,COALESCE(NULLIF(TRIM(ol.product_name_snapshot),''),p.name),ol.unit_price,ol.vat,ol.amount FROM order_lines ol LEFT JOIN products p ON p.id=ol.product_id WHERE ol.order_id=?" + aliasedOrderLineFilter).run(noteId, id);
  } else {
    db.prepare("INSERT INTO delivery_note_lines(delivery_note_id,product_id,quantity,product_name_snapshot,unit_price,vat,amount) SELECT ?,?, ?,p.name,?,?,? FROM products p WHERE p.id=?").run(noteId, Number(order.product_id), Number(order.quantity), Number(order.unit_price || 0), Number(order.vat || 21), Number(order.amount || 0), Number(order.product_id));
  }
  if (Number(note.gtr_enabled ?? 1) !== 0) appendGtrDeliveryLine(noteId);
  invalidateReadCache("delivery_note_lines");
  invalidateReadCache("delivery_notes");
  markCommercialDocumentPdfStale("delivery", noteId);
  return { id: noteId, code: note.code };
}
function appendGtrInvoiceLine(invoiceId) {
  const productId = ensureGtrServiceProduct();
  const activeLineFilter = hasColumn("invoice_lines", "deleted") ? " AND CAST(COALESCE(deleted,0) AS INTEGER)=0" : "";
  const existing = db.prepare(`SELECT id FROM invoice_lines WHERE invoice_id=? AND (line_type='GTR' OR product_id=?)${activeLineFilter} ORDER BY id LIMIT 1`).get(Number(invoiceId), productId);
  if (existing) {
    const restoreDeleted = hasColumn("invoice_lines", "deleted") ? ",deleted=0" : "";
    db.prepare(`UPDATE invoice_lines SET product_id=?,quantity=1,unit_price=1.17,discount=0,vat=21,amount=1.17,description='Gestión de Tratamiento de Residuos (GTR)',line_type='GTR',accounting_account='70500000'${restoreDeleted} WHERE id=?`).run(productId, Number(existing.id));
    invalidateReadCache("invoice_lines");
    return;
  }
  db.prepare("INSERT INTO invoice_lines(invoice_id,product_id,quantity,unit_price,discount,vat,amount,description,line_type,accounting_account) VALUES(?,?,?,?,?,?,?,?,?,?)").run(Number(invoiceId), productId, 1, 1.17, 0, 21, 1.17, "Gestión de Tratamiento de Residuos (GTR)", "GTR", "70500000");
  invalidateReadCache("invoice_lines");
}
function ensureLegacyInvoiceBaseLine(invoice) {
  const id = Number(invoice?.id || 0);
  if (!id) return;
  const activeLineFilter = hasColumn("invoice_lines", "deleted") ? " AND CAST(COALESCE(deleted,0) AS INTEGER)=0" : "";
  const existing = db.prepare(`SELECT id FROM invoice_lines WHERE invoice_id=? AND COALESCE(line_type,'')<>'GTR'${activeLineFilter} LIMIT 1`).get(id);
  if (existing) return;
  const vat = Math.max(0, Number(invoice.vat || 21));
  const storedBase = Number(invoice.base_amount || 0);
  const previousTotal = Math.max(0, Number(invoice.amount || 0));
  const originalBase = Math.round((storedBase > 0 ? storedBase : previousTotal / (1 + vat / 100) + Number.EPSILON) * 100) / 100;
  if (!originalBase) return;
  db.prepare("INSERT INTO invoice_lines(invoice_id,product_id,quantity,unit_price,discount,vat,amount,description,line_type) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(id, 0, 1, originalBase, 0, vat, originalBase, "Importe original de factura (sin desglose)", "LegacyBase");
}
function invoiceShareUrl(req, token) {
  const host = String(req.headers.host || "exclusivas-inteligentes.vercel.app");
  const protocol = host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https";
  return `${protocol}://${host}/api/invoices/share/${encodeURIComponent(token)}`;
}
const commercialPdfConfigs = {
  order: { table: "orders", lines: "order_lines", foreignKey: "order_id", label: "PEDIDO", folder: "pedidos", prefix: "pedido", dateFields: ["order_date", "delivery_date", "created_at"] },
  quote: { table: "quotes", lines: "quote_lines", foreignKey: "quote_id", label: "PRESUPUESTO", folder: "presupuestos", prefix: "presupuesto", dateFields: ["quote_date", "created_at"] },
  delivery: { table: "delivery_notes", lines: "delivery_note_lines", foreignKey: "delivery_note_id", label: "ALBARÁN", folder: "albaranes", prefix: "albaran", dateFields: ["delivery_date", "created_at"] },
};
function commercialPdfConfig(type) {
  const config = commercialPdfConfigs[String(type || "").toLowerCase()];
  if (!config) throw new Error("Tipo de documento no válido");
  return config;
}
function commercialDocumentPdfData(type, documentId) {
  const config = commercialPdfConfig(type);
  const clientNameExpression = ["invoices", "delivery_notes", "shipments"].includes(config.table) ? "COALESCE(NULLIF(TRIM(d.client_name_snapshot),''),c.name)" : "c.name";
  const document = db.prepare(`SELECT d.*,${clientNameExpression} client_name,c.legal_name client_legal_name,c.tax_id client_tax_id,c.external_code client_code,c.address client_address,c.city client_city,c.email client_email,c.phone client_phone FROM ${config.table} d LEFT JOIN clients c ON c.id=d.client_id WHERE d.id=? AND CAST(COALESCE(d.deleted,0) AS INTEGER)=0`).get(Number(documentId));
  if (!document) return null;
  const productNameExpression = ["delivery_note_lines", "order_lines"].includes(config.lines) ? "COALESCE(NULLIF(TRIM(l.product_name_snapshot),''),p.name)" : "p.name";
  const lines = db.prepare(`SELECT l.*,${productNameExpression} product_name,p.sku FROM ${config.lines} l LEFT JOIN products p ON p.id=l.product_id WHERE l.${config.foreignKey}=? ORDER BY l.id`).all(Number(documentId));
  const proof = type === "delivery"
    ? db.prepare("SELECT delivery_signature_data,delivery_recipient_name,delivery_signature_status,delivery_signature_at,delivery_signature_by,delivery_signature_note FROM shipments WHERE order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(Number(document.order_id))
    : null;
  return { ...document, ...(proof || {}), lines };
}
function createCommercialDocumentPdf(document, type) {
  commercialPdfConfig(type);
  return renderCommercialDocumentPdf(document || {}, type);
}
async function uploadCommercialDocumentPdf(buffer, document, type) {
  if (!cloudinaryReady()) return null;
  const config = commercialPdfConfig(type);
  const cloud = String(process.env.CLOUDINARY_CLOUD_NAME).trim();
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = `exclusivas-inteligentes/${config.folder}`;
  const publicId = `${config.prefix}-${Number(document.id)}-${slugifyProductName(document.code || "documento")}.pdf`;
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: "application/pdf" }), publicId);
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("public_id", publicId);
  form.append("overwrite", "true");
  const credentials = Buffer.from(`${String(process.env.CLOUDINARY_API_KEY).trim()}:${String(process.env.CLOUDINARY_API_SECRET).trim()}`).toString("base64");
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloud)}/raw/upload`, { method: "POST", headers: { Authorization: `Basic ${credentials}` }, body: form });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.secure_url) throw new Error(body?.error?.message || "No se pudo subir el documento a Cloudinary");
  return { public_id: body.public_id || publicId, secure_url: body.secure_url, bytes: Number(body.bytes || buffer.length) };
}
async function ensureCommercialDocumentPdf(type, documentId, actor = "Sistema", force = false) {
  const config = commercialPdfConfig(type);
  const current = commercialDocumentPdfData(type, documentId);
  if (!current) throw new Error(`${config.label[0] + config.label.slice(1).toLowerCase()} no encontrado`);
  if (!force && current.pdf_status === "Generado" && current.pdf_generated_at && current.share_token) return current;
  const pdf = createCommercialDocumentPdf(current, type);
  const uploaded = await uploadCommercialDocumentPdf(pdf, current, type);
  const now = new Date().toISOString();
  const shareToken = current.share_token || randomBytes(24).toString("hex");
  const status = uploaded ? "Generado" : "Generado local · Cloudinary no configurado";
  db.prepare(`UPDATE ${config.table} SET pdf_public_id=?,pdf_url=?,pdf_bytes=?,pdf_sha256=?,pdf_generated_at=?,pdf_status=?,share_token=?,updated_at=? WHERE id=?`).run(uploaded?.public_id || current.pdf_public_id || null, uploaded?.secure_url || current.pdf_url || null, uploaded?.bytes || pdf.length, createHash("sha256").update(pdf).digest("hex"), now, status, shareToken, now, Number(documentId));
  recordAudit(actor, "POST", `${config.table}/${Number(documentId)}/pdf`, `Generar PDF de ${config.label.toLowerCase()}`, JSON.stringify({ document_id: Number(documentId), code: current.code, storage: uploaded ? "Cloudinary" : "local" }));
  invalidateReadCache(config.table);
  return { ...current, pdf_public_id: uploaded?.public_id || current.pdf_public_id || null, pdf_url: uploaded?.secure_url || current.pdf_url || null, pdf_bytes: uploaded?.bytes || pdf.length, pdf_sha256: createHash("sha256").update(pdf).digest("hex"), pdf_generated_at: now, pdf_status: status, share_token: shareToken, _pdf: pdf };
}
function markCommercialDocumentPdfStale(type, documentId) {
  const config = commercialPdfConfig(type);
  if (!documentId || !hasColumn(config.table, "pdf_status")) return;
  db.prepare(`UPDATE ${config.table} SET pdf_status='Pendiente de regenerar',updated_at=? WHERE id=?`).run(new Date().toISOString(), Number(documentId));
  invalidateReadCache(config.table);
}
function documentShareUrl(req, type, token) {
  const host = String(req.headers.host || "exclusivas-inteligentes.vercel.app");
  const protocol = host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https";
  return `${protocol}://${host}/api/documents/${encodeURIComponent(type)}/share/${encodeURIComponent(token)}`;
}
let remoteMode = process.env.DATABASE_MODE === "remote";
if (!remoteMode && !existsSync(dir)) mkdirSync(dir);
const localDatabasePath = join(dir, process.env.DATABASE_LOCAL_PATH || (remoteMode ? "excluvas-local.sqlite" : "excluvas.sqlite"));
let localDatabase = null;
let remoteDatabase = null;
function openLocalDatabase() {
  if (!localDatabase) {
    localDatabase = new DatabaseSync(localDatabasePath);
    localDatabase.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-64000; PRAGMA foreign_keys=ON;");
  }
  return localDatabase;
}
let db = remoteMode
  ? createRemoteDatabaseSync({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN })
  : openLocalDatabase();
function databaseSource() {
  return remoteMode ? "Turso" : "SQLite local";
}
function localDatabaseReady() {
  if (!existsSync(localDatabasePath)) return false;
  if (!localDatabase) {
    let probe = null;
    try {
      probe = new DatabaseSync(localDatabasePath);
      return ["users", "clients", "products", "orders"].every((table) => Boolean(probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)));
    } catch {
      return false;
    } finally {
      try { probe?.close(); } catch {}
    }
  }
  try {
    return ["users", "clients", "products", "orders"].every((table) => Boolean(localDatabase.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)));
  } catch {
    return false;
  }
}
function selectDatabaseMode(mode) {
  const nextMode = String(mode || "").toLowerCase() === "remote" ? "remote" : "local";
  if (nextMode === "local" && !localDatabaseReady()) throw new Error("La copia local no está preparada. Sincroniza Turso antes de cambiar a SQLite local.");
  if (nextMode === "remote") {
    if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) throw new Error("Turso no está configurado en este equipo.");
    if (!remoteDatabase) remoteDatabase = createRemoteDatabaseSync({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  }
  remoteMode = nextMode === "remote";
  db = remoteMode ? remoteDatabase : openLocalDatabase();
  readCache.clear();
  return { mode: remoteMode ? "remote" : "local", source: databaseSource(), local_ready: localDatabaseReady(), turso_configured: Boolean(process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN) };
}
// Ajustes de SQLite para el uso local habitual: lecturas ágiles, escrituras
// concurrentes sin bloquear la aplicación y menos trabajo de disco.
db.exec(`CREATE TABLE IF NOT EXISTS purchase_orders(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,supplier_id INTEGER,status TEXT DEFAULT 'Borrador',order_date TEXT DEFAULT CURRENT_DATE,expected_date TEXT,amount REAL DEFAULT 0,notes TEXT);`);
for (const column of ["updated_at TEXT", "stock_applied_at TEXT", "stock_applied_by TEXT", "supplier_invoice_code TEXT", "invoice_date TEXT", "payment_terms_snapshot TEXT", "payment_due_date TEXT", "payment_status TEXT DEFAULT 'Pendiente'", "payment_paid_at TEXT", "payment_reference TEXT", "ocr_file_name TEXT", "ocr_extracted_text TEXT", "delivery_warehouse_id INTEGER", "delivery_address TEXT", "delivery_city TEXT"] ) {
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN ${column}`); } catch {}
}
db.exec(`CREATE TABLE IF NOT EXISTS purchase_order_lines(id INTEGER PRIMARY KEY AUTOINCREMENT,purchase_order_id INTEGER NOT NULL,product_id INTEGER NOT NULL,quantity REAL DEFAULT 0,unit_cost REAL DEFAULT 0,amount REAL DEFAULT 0);`);
for (const column of ["quantity_unit TEXT DEFAULT 'unidad'", "supplier_product_name TEXT", "supplier_ref TEXT", "supplier_alias_id INTEGER", "source_text TEXT", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]) {
  try { db.exec(`ALTER TABLE purchase_order_lines ADD COLUMN ${column}`); } catch {}
}
db.exec(`CREATE TABLE IF NOT EXISTS supplier_product_aliases(id INTEGER PRIMARY KEY AUTOINCREMENT,supplier_id INTEGER NOT NULL,product_id INTEGER NOT NULL,alias_name TEXT NOT NULL,normalized_alias TEXT NOT NULL,supplier_ref TEXT,quantity_unit TEXT DEFAULT 'unidad',units_per_order REAL DEFAULT 1,source TEXT DEFAULT 'Manual',active INTEGER DEFAULT 1,created_by TEXT,created_at TEXT,updated_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS supplier_recurrent_items(id INTEGER PRIMARY KEY AUTOINCREMENT,supplier_id INTEGER NOT NULL,product_id INTEGER NOT NULL,quantity REAL DEFAULT 1,quantity_unit TEXT DEFAULT 'unidad',unit_cost REAL DEFAULT 0,supplier_alias_id INTEGER,active INTEGER DEFAULT 1,created_by TEXT,created_at TEXT,updated_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS purchase_order_observations(id INTEGER PRIMARY KEY AUTOINCREMENT,purchase_order_id INTEGER NOT NULL,observation TEXT NOT NULL,created_by TEXT,created_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS purchase_order_attachments(id INTEGER PRIMARY KEY AUTOINCREMENT,purchase_order_id INTEGER NOT NULL,file_name TEXT NOT NULL,mime_type TEXT NOT NULL,file_data TEXT NOT NULL,file_size INTEGER DEFAULT 0,uploaded_by TEXT,created_at TEXT NOT NULL);`);
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_supplier_alias_normalized ON supplier_product_aliases(supplier_id,normalized_alias)"); } catch {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_supplier_recurrent_product ON supplier_recurrent_items(supplier_id,product_id)"); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS goods_receipts(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,supplier_id INTEGER NOT NULL,purchase_order_id INTEGER,purchase_invoice_id INTEGER,warehouse_id INTEGER,receipt_date TEXT NOT NULL,status TEXT DEFAULT 'Borrador',validation_status TEXT DEFAULT 'Pendiente',validated_by TEXT,validated_at TEXT,notes TEXT,created_by TEXT,received_by TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
for (const column of ["purchase_invoice_id INTEGER", "validation_status TEXT DEFAULT 'Pendiente'", "validated_by TEXT", "validated_at TEXT", "client_id INTEGER", "counterparty_type TEXT DEFAULT 'Proveedor'", "stock_applied INTEGER DEFAULT 1", "stock_on_validation INTEGER DEFAULT 1", "stock_added_quantity REAL DEFAULT -1", "stock_applied_at TEXT", "stock_applied_by TEXT"]) {
  try { db.exec(`ALTER TABLE goods_receipts ADD COLUMN ${column}`); } catch {}
}
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
  for (const column of ["purchase_invoice_id INTEGER", "validation_status TEXT DEFAULT 'Pendiente'", "validated_by TEXT", "validated_at TEXT", "client_id INTEGER", "counterparty_type TEXT DEFAULT 'Proveedor'", "stock_applied INTEGER DEFAULT 1", "stock_on_validation INTEGER DEFAULT 1", "stock_added_quantity REAL DEFAULT -1", "stock_applied_at TEXT", "stock_applied_by TEXT"]) {
    try { db.prepare(`ALTER TABLE goods_receipts ADD COLUMN ${column}`).run(); } catch {}
  }
}
db.exec(`CREATE TABLE IF NOT EXISTS goods_receipt_lines(id INTEGER PRIMARY KEY AUTOINCREMENT,receipt_id INTEGER NOT NULL,product_id INTEGER NOT NULL,product_name_snapshot TEXT,expected_quantity REAL DEFAULT 0,received_quantity REAL DEFAULT 0,damaged_quantity REAL DEFAULT 0,substituted_quantity REAL DEFAULT 0,substitute_product_id INTEGER,unit_cost REAL DEFAULT 0,expected_value REAL DEFAULT 0,received_value REAL DEFAULT 0,economic_difference REAL DEFAULT 0,status TEXT DEFAULT 'Correcta',lot_id INTEGER,lot_code TEXT,expiry_date TEXT,notes TEXT,location_verified_status TEXT DEFAULT 'Pendiente',location_verified_code TEXT,location_verified_reason TEXT,location_verified_by TEXT,location_verified_at TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
for (const column of ["damaged_quantity REAL DEFAULT 0", "substituted_quantity REAL DEFAULT 0", "substitute_product_id INTEGER", "expected_value REAL DEFAULT 0", "received_value REAL DEFAULT 0", "economic_difference REAL DEFAULT 0", "lot_id INTEGER", "lot_code TEXT", "expiry_date TEXT", "quantity_unit TEXT DEFAULT 'unidad'", "location_verified_status TEXT DEFAULT 'Pendiente'", "location_verified_code TEXT", "location_verified_reason TEXT", "location_verified_by TEXT", "location_verified_at TEXT"]) {
  try { db.exec(`ALTER TABLE goods_receipt_lines ADD COLUMN ${column}`); } catch {}
}
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
  for (const column of ["damaged_quantity REAL DEFAULT 0", "substituted_quantity REAL DEFAULT 0", "substitute_product_id INTEGER", "expected_value REAL DEFAULT 0", "received_value REAL DEFAULT 0", "economic_difference REAL DEFAULT 0", "lot_id INTEGER", "lot_code TEXT", "expiry_date TEXT", "quantity_unit TEXT DEFAULT 'unidad'"]) {
    try { db.prepare(`ALTER TABLE goods_receipt_lines ADD COLUMN ${column}`).run(); } catch {}
  }
}
db.exec(`CREATE TABLE IF NOT EXISTS goods_receipt_incidents(id INTEGER PRIMARY KEY AUTOINCREMENT,receipt_id INTEGER NOT NULL,receipt_line_id INTEGER,supplier_id INTEGER,type TEXT DEFAULT 'Diferencia',description TEXT NOT NULL,expected_quantity REAL,received_quantity REAL,damaged_quantity REAL DEFAULT 0,substituted_quantity REAL DEFAULT 0,substitute_product_id INTEGER,economic_difference REAL DEFAULT 0,status TEXT DEFAULT 'Abierta',attachment_name TEXT,attachment_mime TEXT,attachment_data TEXT,attachments_json TEXT,claim_status TEXT DEFAULT 'No reclamada',claim_message TEXT,claim_created_by TEXT,claim_created_at TEXT,created_by TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
for (const column of ["damaged_quantity REAL DEFAULT 0", "substituted_quantity REAL DEFAULT 0", "substitute_product_id INTEGER", "economic_difference REAL DEFAULT 0", "attachments_json TEXT", "claim_status TEXT DEFAULT 'No reclamada'", "claim_message TEXT", "claim_created_by TEXT", "claim_created_at TEXT", "resolution TEXT", "resolved_by TEXT", "resolved_at TEXT"]) {
  try { db.exec(`ALTER TABLE goods_receipt_incidents ADD COLUMN ${column}`); } catch {}
}
db.exec(`CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,content TEXT NOT NULL,priority TEXT DEFAULT 'Normal',module TEXT DEFAULT 'General',record_id INTEGER,important INTEGER DEFAULT 0,completed INTEGER DEFAULT 0,created_at TEXT DEFAULT CURRENT_TIMESTAMP);`);
for (const column of ["status TEXT DEFAULT 'Pendiente'", "resolution TEXT", "resolved_at TEXT", "resolved_by TEXT", "created_by TEXT"]) {
  try { db.exec(`ALTER TABLE notes ADD COLUMN ${column}`); } catch {}
}
db.exec(`CREATE TABLE IF NOT EXISTS document_templates(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,title TEXT NOT NULL,type TEXT NOT NULL,format TEXT DEFAULT 'HTML',description TEXT,subject TEXT,content TEXT NOT NULL,status TEXT DEFAULT 'Activa',created_by TEXT DEFAULT 'Usuario local',created_at TEXT,updated_at TEXT);`);
try { db.exec("ALTER TABLE document_templates ADD COLUMN format TEXT DEFAULT 'HTML'"); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS returns(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,client_id INTEGER,invoice_id INTEGER,product_id INTEGER,quantity REAL DEFAULT 0,reason TEXT,status TEXT DEFAULT 'Pendiente',amount REAL DEFAULT 0,return_condition TEXT DEFAULT 'Apta para stock',stock_destination TEXT DEFAULT 'Stock disponible',stock_applied_quantity REAL DEFAULT 0,quarantine_reason TEXT,lot_id INTEGER,lot_code_snapshot TEXT,expiry_date_snapshot TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP);`);
for (const column of ["stock_applied_at TEXT", "stock_applied_by TEXT", "stock_applied_quantity REAL DEFAULT 0", "warehouse_id INTEGER", "order_id INTEGER", "shipment_id INTEGER", "order_line_id INTEGER", "return_date TEXT", "reviewed_by TEXT", "reviewed_at TEXT", "authorized_by TEXT", "authorized_at TEXT", "return_condition TEXT DEFAULT 'Apta para stock'", "stock_destination TEXT DEFAULT 'Stock disponible'", "quarantine_reason TEXT", "lot_id INTEGER", "lot_code_snapshot TEXT", "expiry_date_snapshot TEXT"]) {
  try { db.prepare(`ALTER TABLE returns ADD COLUMN ${column}`).run(); } catch {}
}
// El snapshot del cliente y producto de una devolución se obtiene al crearla.
for (const column of ["client_name_snapshot TEXT", "product_name_snapshot TEXT"]) { try { db.prepare(`ALTER TABLE returns ADD COLUMN ${column}`).run(); } catch {} }
db.exec(`CREATE TABLE IF NOT EXISTS collection_points(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE,name TEXT NOT NULL,client_id INTEGER,address TEXT,city TEXT,contact TEXT,phone TEXT,email TEXT,opening_hours TEXT,opening_time TEXT,closing_time TEXT,notes TEXT);`);
try { db.exec("ALTER TABLE collection_points ADD COLUMN client_id INTEGER"); } catch {}
try { db.exec("ALTER TABLE collection_points ADD COLUMN opening_time TEXT"); } catch {}
try { db.exec("ALTER TABLE collection_points ADD COLUMN closing_time TEXT"); } catch {}
try { db.exec("ALTER TABLE collection_points ADD COLUMN latitude REAL"); } catch {}
try { db.exec("ALTER TABLE collection_points ADD COLUMN longitude REAL"); } catch {}
try { db.exec("ALTER TABLE collection_points ADD COLUMN geocoded_at TEXT"); } catch {}
try { db.exec("ALTER TABLE collection_points ADD COLUMN geocoding_status TEXT DEFAULT 'Pendiente'"); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS audit_logs(id INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT DEFAULT 'Usuario local',method TEXT NOT NULL,resource TEXT NOT NULL,action TEXT NOT NULL,details TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP);CREATE TABLE IF NOT EXISTS product_location_history(id INTEGER PRIMARY KEY AUTOINCREMENT,product_id INTEGER NOT NULL,previous_location TEXT,current_location TEXT,changed_by TEXT DEFAULT 'Usuario local',changed_at TEXT DEFAULT CURRENT_TIMESTAMP,source TEXT DEFAULT 'CRM');`);
db.exec(`CREATE TABLE IF NOT EXISTS scheduled_tasks(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,action_text TEXT NOT NULL,schedule_type TEXT DEFAULT 'Unica',recurrence TEXT,next_run TEXT,status TEXT DEFAULT 'Activa',last_run TEXT,last_result TEXT,created_by TEXT DEFAULT 'Usuario local',created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS backup_snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,created_at TEXT NOT NULL,created_by TEXT,source TEXT DEFAULT 'Turso',tables_json TEXT NOT NULL,data_base64 TEXT NOT NULL,checksum TEXT NOT NULL,status TEXT DEFAULT 'Disponible',restored_at TEXT,restored_by TEXT,size_bytes INTEGER DEFAULT 0);`);
db.exec(`CREATE TABLE IF NOT EXISTS delivery_routes(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,route_name TEXT,route_date TEXT NOT NULL,driver TEXT,vehicle TEXT,status TEXT DEFAULT 'Planificada',radius_meters REAL DEFAULT 150,origin_address TEXT,origin_latitude REAL,origin_longitude REAL,notes TEXT,created_by TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS delivery_route_positions(id INTEGER PRIMARY KEY AUTOINCREMENT,route_id INTEGER NOT NULL,latitude REAL NOT NULL,longitude REAL NOT NULL,accuracy_m REAL,speed_mps REAL,heading REAL,recorded_at TEXT NOT NULL,created_by TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS driver_daily_closures(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,closure_date TEXT NOT NULL,driver TEXT,vehicle_id INTEGER,route_id INTEGER,route_code TEXT,status TEXT DEFAULT 'Pendiente de revisar',deliveries_total INTEGER DEFAULT 0,delivered_total INTEGER DEFAULT 0,incident_total INTEGER DEFAULT 0,pending_total INTEGER DEFAULT 0,cash_total REAL DEFAULT 0,card_total REAL DEFAULT 0,transfer_total REAL DEFAULT 0,other_total REAL DEFAULT 0,total_collected REAL DEFAULT 0,cash_handover_amount REAL,cash_difference REAL,km_start REAL,km_end REAL,distance_km REAL,fuel_liters REAL DEFAULT 0,fuel_amount REAL DEFAULT 0,fuel_station TEXT,fuel_reference TEXT,notes TEXT,reviewed_by TEXT,reviewed_at TEXT,created_by TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS vehicles(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,name TEXT NOT NULL,plate TEXT UNIQUE,brand TEXT,model TEXT,active INTEGER DEFAULT 1,odometer_km REAL DEFAULT 0,maintenance_interval_km REAL DEFAULT 30000,maintenance_interval_days INTEGER DEFAULT 180,next_maintenance_km REAL,next_maintenance_date TEXT,notes TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS vehicle_trips(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,vehicle_id INTEGER NOT NULL,route_id INTEGER,route_date TEXT NOT NULL,route_code TEXT,driver TEXT,planned_distance_km REAL DEFAULT 0,start_km REAL,end_km REAL,distance_km REAL,status TEXT DEFAULT 'Planificada',notes TEXT,created_by TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS vehicle_refuels(id INTEGER PRIMARY KEY AUTOINCREMENT,vehicle_id INTEGER NOT NULL,trip_id INTEGER,fuel_date TEXT NOT NULL,station TEXT,liters REAL DEFAULT 0,amount REAL DEFAULT 0,ticket_reference TEXT,odometer_km REAL,notes TEXT,created_by TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS vehicle_maintenance(id INTEGER PRIMARY KEY AUTOINCREMENT,vehicle_id INTEGER NOT NULL,maintenance_date TEXT NOT NULL,maintenance_km REAL DEFAULT 0,maintenance_type TEXT NOT NULL,amount REAL DEFAULT 0,next_due_km REAL,next_due_date TEXT,notes TEXT,status TEXT DEFAULT 'Realizado',created_by TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
for (const column of ["route_name TEXT", "vehicle_id INTEGER"]) { try { db.exec(`ALTER TABLE delivery_routes ADD COLUMN ${column}`); } catch {} }
db.exec(`CREATE TABLE IF NOT EXISTS delivery_route_stops(id INTEGER PRIMARY KEY AUTOINCREMENT,route_id INTEGER NOT NULL,position INTEGER NOT NULL,shipment_id INTEGER,client_id INTEGER,collection_point_id INTEGER,client_name TEXT,address TEXT,city TEXT,opening_time TEXT,closing_time TEXT,latitude REAL,longitude REAL,distance_km REAL DEFAULT 0,status TEXT DEFAULT 'Pendiente',load_confirmed INTEGER DEFAULT 0,notes TEXT,driver_notes TEXT,invoice_delivery_method TEXT,created_at TEXT,updated_at TEXT);`);
for (const column of ["opening_time TEXT", "closing_time TEXT", "load_confirmed INTEGER DEFAULT 0", "driver_notes TEXT", "invoice_delivery_method TEXT"]) { try { db.exec(`ALTER TABLE delivery_route_stops ADD COLUMN ${column}`); } catch {} }
try {
  const duplicateTasks = db.prepare(`SELECT id FROM scheduled_tasks WHERE status='Activa' AND id NOT IN (SELECT MIN(id) FROM scheduled_tasks WHERE status='Activa' GROUP BY LOWER(TRIM(title)),LOWER(TRIM(action_text)),schedule_type,COALESCE(recurrence,''))`).all();
  for (const task of duplicateTasks) db.prepare("UPDATE scheduled_tasks SET status='Pausada',last_result='Pausada automáticamente: tarea duplicada',updated_at=? WHERE id=?").run(new Date().toISOString(), task.id);
} catch {}
db.exec(`CREATE TABLE IF NOT EXISTS expenses(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,client_id INTEGER,expense_date TEXT NOT NULL,category TEXT DEFAULT 'Otros',vendor TEXT,amount REAL DEFAULT 0,vat REAL DEFAULT 21,payment_method TEXT DEFAULT 'Tarjeta',notes TEXT,attachment_name TEXT,attachment_mime TEXT,attachment_data TEXT,status TEXT DEFAULT 'Pendiente',created_by TEXT,route_id INTEGER,route_code TEXT,vehicle_id INTEGER,driver TEXT,created_at TEXT,updated_at TEXT);`);
for (const column of ["status TEXT DEFAULT 'Pendiente'", "created_by TEXT", "route_id INTEGER", "route_code TEXT", "vehicle_id INTEGER", "driver TEXT"]) { try { db.exec(`ALTER TABLE expenses ADD COLUMN ${column}`); } catch {} }
db.exec(`CREATE TABLE IF NOT EXISTS ocr_documents(id INTEGER PRIMARY KEY AUTOINCREMENT,file_name TEXT NOT NULL,mime_type TEXT,file_size INTEGER DEFAULT 0,document_type TEXT DEFAULT 'Otro',detected_email TEXT,detected_total TEXT,extracted_text TEXT,status TEXT DEFAULT 'Pendiente',created_by TEXT DEFAULT 'Usuario local',created_at TEXT,updated_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS web_registrations(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL DEFAULT 'cliente',company_name TEXT NOT NULL,tax_id TEXT,contact_name TEXT NOT NULL,email TEXT NOT NULL,phone TEXT,address TEXT,city TEXT,message TEXT,status TEXT NOT NULL DEFAULT 'Pendiente de validar',created_at TEXT,updated_at TEXT,reviewed_by TEXT,reviewed_at TEXT);`);
for (const column of ["commercial_name TEXT", "delivery_address TEXT", "delivery_city TEXT", "crm_record_id INTEGER", "crm_record_type TEXT", "rejection_reason TEXT"]) {
  try { db.exec(`ALTER TABLE web_registrations ADD COLUMN ${column}`); } catch {}
}
db.exec(`CREATE TABLE IF NOT EXISTS web_promotions(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,title TEXT NOT NULL,promotion_type TEXT NOT NULL DEFAULT 'flash',description TEXT,kicker TEXT,discount_type TEXT NOT NULL DEFAULT 'percent',discount_value REAL DEFAULT 0,start_at TEXT NOT NULL,end_at TEXT NOT NULL,min_quantity REAL DEFAULT 0,stock_limit REAL,product_ids TEXT NOT NULL DEFAULT '[]',image_url TEXT,conditions TEXT,status TEXT NOT NULL DEFAULT 'Borrador',created_by TEXT,created_at TEXT,updated_at TEXT,published_at TEXT,published_by TEXT,paused_at TEXT,paused_by TEXT,deleted INTEGER DEFAULT 0,deleted_at TEXT,deleted_by TEXT);`);
try { db.exec("CREATE INDEX IF NOT EXISTS idx_web_promotions_status_dates ON web_promotions(status,start_at,end_at)"); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS whatsapp_messages(id INTEGER PRIMARY KEY AUTOINCREMENT,wa_id TEXT,client_id INTEGER,direction TEXT DEFAULT 'Entrante',message_type TEXT DEFAULT 'Texto',content TEXT,media_name TEXT,media_mime TEXT,media_data TEXT,status TEXT DEFAULT 'Pendiente',transcription TEXT,human_review INTEGER DEFAULT 0,suggested_action TEXT,created_at TEXT,updated_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS product_price_history(id INTEGER PRIMARY KEY AUTOINCREMENT,product_id INTEGER NOT NULL,supplier_id INTEGER,price_type TEXT DEFAULT 'Coste',amount REAL DEFAULT 0,currency TEXT DEFAULT 'EUR',valid_from TEXT,valid_to TEXT,source TEXT,notes TEXT,created_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS product_suppliers(id INTEGER PRIMARY KEY AUTOINCREMENT,product_id INTEGER NOT NULL,supplier_id INTEGER NOT NULL,supplier_ref TEXT,unit_cost REAL DEFAULT 0,minimum_order REAL DEFAULT 0,order_unit TEXT DEFAULT 'caja',transport_cost REAL DEFAULT 0,lead_time_days INTEGER DEFAULT 0,promotion TEXT,rappel_percent REAL DEFAULT 0,reliability_percent REAL DEFAULT 0,is_primary INTEGER DEFAULT 0,is_fixed INTEGER DEFAULT 0,active INTEGER DEFAULT 1,created_at TEXT,updated_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS import_batches(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,source_system TEXT NOT NULL,source_file TEXT NOT NULL,entity TEXT NOT NULL,status TEXT DEFAULT 'Pendiente',rows_read INTEGER DEFAULT 0,rows_inserted INTEGER DEFAULT 0,rows_updated INTEGER DEFAULT 0,rows_skipped INTEGER DEFAULT 0,started_at TEXT,completed_at TEXT,notes TEXT,created_by TEXT DEFAULT 'Sistema',created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS import_records(id INTEGER PRIMARY KEY AUTOINCREMENT,batch_id INTEGER NOT NULL,entity TEXT NOT NULL,source_code TEXT,local_id INTEGER,action TEXT NOT NULL,payload_hash TEXT,source_file TEXT,notes TEXT,created_at TEXT,updated_at TEXT,deleted TEXT DEFAULT '0',deleted_at TEXT,deleted_by TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS product_lots(id INTEGER PRIMARY KEY AUTOINCREMENT,product_id INTEGER NOT NULL,lot_code TEXT NOT NULL,quantity REAL DEFAULT 0,quarantine_quantity REAL DEFAULT 0,waste_quantity REAL DEFAULT 0,expiry_date TEXT,received_date TEXT,warehouse_id INTEGER,created_at TEXT,updated_at TEXT);`);
for (const column of ["quarantine_quantity REAL DEFAULT 0", "waste_quantity REAL DEFAULT 0", "barcode TEXT"]) {
  try { db.prepare(`ALTER TABLE product_lots ADD COLUMN ${column}`).run(); } catch {}
}
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
  for (const [table, columns] of [
    ["returns", ["stock_applied_quantity REAL DEFAULT 0", "return_condition TEXT DEFAULT 'Apta para stock'", "stock_destination TEXT DEFAULT 'Stock disponible'", "quarantine_reason TEXT", "lot_id INTEGER", "lot_code_snapshot TEXT", "expiry_date_snapshot TEXT"]],
    ["product_lots", ["quarantine_quantity REAL DEFAULT 0", "waste_quantity REAL DEFAULT 0", "barcode TEXT"]],
    ["inventory_movements", ["stock_effect REAL"]],
  ]) {
    for (const column of columns) { try { db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column}`).run(); } catch {} }
  }
}
db.exec(`CREATE TABLE IF NOT EXISTS product_equivalents(id INTEGER PRIMARY KEY AUTOINCREMENT,product_id INTEGER NOT NULL,equivalent_product_id INTEGER NOT NULL,priority INTEGER DEFAULT 1,notes TEXT,active INTEGER DEFAULT 1,created_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS purchase_suggestions(id INTEGER PRIMARY KEY AUTOINCREMENT,product_id INTEGER NOT NULL,suggested_quantity REAL DEFAULT 0,reason TEXT,status TEXT DEFAULT 'Pendiente de validar',recommended_supplier_id INTEGER,comparison TEXT,created_at TEXT,updated_at TEXT,validated_by TEXT,validated_at TEXT);`);
db.exec(`CREATE TABLE IF NOT EXISTS purchase_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,request_type TEXT DEFAULT 'Solicitud de oferta',status TEXT DEFAULT 'Borrador',product_ids TEXT,supplier_ids TEXT,notes TEXT,created_by TEXT,validated_by TEXT,created_at TEXT,updated_at TEXT,public_token TEXT,channels TEXT,sent_at TEXT);`);
for (const column of ["public_token TEXT", "channels TEXT", "sent_at TEXT", "valid_until TEXT"]) { try { db.exec(`ALTER TABLE purchase_requests ADD COLUMN ${column}`); } catch {} }
db.exec(`CREATE TABLE IF NOT EXISTS purchase_request_offers(id INTEGER PRIMARY KEY AUTOINCREMENT,request_id INTEGER NOT NULL,supplier_id INTEGER,supplier_ref TEXT,contact_name TEXT,email TEXT,valid_until TEXT,delivery_days INTEGER DEFAULT 0,notes TEXT,lines_json TEXT NOT NULL,status TEXT DEFAULT 'Recibida',created_at TEXT,updated_at TEXT);`);
for (const [table, columns] of [["orders", ["collection_point_id", "prepared_by", "shipped_by", "delivered_by", "address", "delivery_city", "preparation_date", "shipping_date", "loading_notes", "driver_notes"]], ["shipments", ["collection_point_id", "prepared_by", "shipped_by", "delivered_by", "preparation_date", "delivery_city", "driver_notes"]]]) for (const column of columns) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`); } catch {} }
try { db.exec("ALTER TABLE orders ADD COLUMN source_order_id INTEGER"); } catch {}
try { db.exec("ALTER TABLE orders ADD COLUMN urgent INTEGER DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE orders ADD COLUMN created_by TEXT"); } catch {}
for (const column of ["order_id", "delivery_note_id"]) { try { db.exec(`ALTER TABLE invoices ADD COLUMN ${column} INTEGER`); } catch {} }
for (const column of [
  "client_name_snapshot TEXT",
  "client_legal_name_snapshot TEXT",
  "client_tax_id_snapshot TEXT",
  "client_billing_address_snapshot TEXT",
  "client_billing_city_snapshot TEXT",
  "client_delivery_address_snapshot TEXT",
  "client_delivery_city_snapshot TEXT",
  "client_email_snapshot TEXT",
  "client_phone_snapshot TEXT",
  "customer_snapshot_json TEXT",
]) { try { db.exec(`ALTER TABLE invoices ADD COLUMN ${column}`); } catch {} }
try { db.exec("ALTER TABLE quotes ADD COLUMN converted_order_id INTEGER"); } catch {}
for (const column of ["return_date", "reviewed_by", "reviewed_at", "authorized_by", "authorized_at"]) {
  try { db.exec(`ALTER TABLE returns ADD COLUMN ${column} TEXT`); } catch {}
}
try { db.exec("ALTER TABLE orders ADD COLUMN stock_alert INTEGER DEFAULT 0"); } catch {}
db.exec(
  `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT,username TEXT UNIQUE NOT NULL,password TEXT NOT NULL,role TEXT DEFAULT 'user',must_change INTEGER DEFAULT 1);CREATE TABLE IF NOT EXISTS suppliers(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,phone TEXT,email TEXT,address TEXT);CREATE TABLE IF NOT EXISTS warehouses(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,address TEXT);CREATE TABLE IF NOT EXISTS delivery_notes(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,order_id INTEGER,client_id INTEGER,status TEXT DEFAULT 'Pendiente',gtr_enabled INTEGER DEFAULT 1);CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id INTEGER,amount REAL DEFAULT 0,payment_date TEXT DEFAULT CURRENT_DATE,method TEXT DEFAULT 'Transferencia');CREATE TABLE IF NOT EXISTS clients(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,phone TEXT,email TEXT,address TEXT);CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,unit_price REAL DEFAULT 0,stock REAL DEFAULT 0);CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,client_id INTEGER,product_id INTEGER,quantity REAL DEFAULT 0,amount REAL DEFAULT 0,status TEXT DEFAULT 'Pendiente');CREATE TABLE IF NOT EXISTS quotes(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,client_id INTEGER,amount REAL DEFAULT 0,status TEXT DEFAULT 'Borrador');CREATE TABLE IF NOT EXISTS invoices(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,client_id INTEGER,amount REAL DEFAULT 0,status TEXT DEFAULT 'Pendiente',vat REAL DEFAULT 21,gtr_enabled INTEGER DEFAULT 1);`,
);
for (const column of ["notes TEXT", "reference TEXT", "status TEXT DEFAULT 'Aplicado'", "voided_at TEXT", "voided_by TEXT", "void_reason TEXT", "reversal_of_id INTEGER", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]) {
  try { db.exec(`ALTER TABLE payments ADD COLUMN ${column}`); } catch {}
}
// Las cuentas del portal deben disponer de estas columnas tanto en una base
// nueva como en instalaciones existentes. El bloque anterior a las tablas
// base solo cubre instalaciones antiguas.
for (const [table, columns] of [["web_registrations", ["portal_password_hash TEXT"]], ["clients", ["portal_password_hash TEXT", "portal_access_enabled INTEGER DEFAULT 0", "legal_name TEXT"]], ["suppliers", ["portal_password_hash TEXT", "portal_access_enabled INTEGER DEFAULT 0"]]]) {
  for (const column of columns) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); } catch {} }
}
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
  for (const [table, columns] of [["web_registrations", ["portal_password_hash TEXT"]], ["clients", ["portal_password_hash TEXT", "portal_access_enabled INTEGER DEFAULT 0", "legal_name TEXT"]], ["suppliers", ["portal_password_hash TEXT", "portal_access_enabled INTEGER DEFAULT 0"]]]) {
    for (const column of columns) { try { db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column}`).run(); } catch {} }
  }
}
for (const [table, columns] of [
  ["clients", ["city TEXT", "tax_id TEXT", "contact TEXT", "contacts_json TEXT", "payment_terms TEXT", "weekly_closed_day TEXT", "invoice_delivery_method TEXT", "equivalence_surcharge_enabled INTEGER DEFAULT 0", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
  ["suppliers", ["active INTEGER DEFAULT 1", "contacts_json TEXT", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
  ["orders", ["unit_price REAL DEFAULT 0", "discount REAL DEFAULT 0", "vat REAL DEFAULT 21", "notes TEXT", "loading_notes TEXT", "driver_notes TEXT", "delivery_date TEXT", "address TEXT", "collection_point_id INTEGER", "prepared_by TEXT", "shipped_by TEXT", "delivered_by TEXT", "preparation_date TEXT", "shipping_date TEXT", "delivery_city TEXT", "urgent INTEGER DEFAULT 0", "created_by TEXT", "stock_alert INTEGER DEFAULT 0", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
  ["products", ["sku TEXT", "cost_price REAL DEFAULT 0", "category TEXT", "format TEXT", "unit TEXT", "vat REAL DEFAULT 21", "stock_reserved REAL DEFAULT 0", "active INTEGER DEFAULT 1", "product_status TEXT DEFAULT 'Activo'", "min_stock REAL DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
  ["delivery_notes", ["created_at TEXT", "updated_at TEXT", "deleted INTEGER DEFAULT 0"]],
  ["invoices", ["issue_date TEXT", "due_date TEXT", "client_name_snapshot TEXT", "client_legal_name_snapshot TEXT", "client_tax_id_snapshot TEXT", "client_billing_address_snapshot TEXT", "client_billing_city_snapshot TEXT", "client_delivery_address_snapshot TEXT", "client_delivery_city_snapshot TEXT", "client_email_snapshot TEXT", "client_phone_snapshot TEXT", "customer_snapshot_json TEXT", "created_at TEXT", "updated_at TEXT", "deleted INTEGER DEFAULT 0"]],
  ["payments", ["status TEXT DEFAULT 'Aplicado'", "voided_at TEXT", "voided_by TEXT", "void_reason TEXT", "reversal_of_id INTEGER", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
  ["notes", ["deleted INTEGER DEFAULT 0", "updated_at TEXT"]],
]) {
  for (const column of columns) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); } catch {} }
}
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
  for (const [table, columns] of [
    ["clients", ["city TEXT", "tax_id TEXT", "contact TEXT", "contacts_json TEXT", "payment_terms TEXT", "weekly_closed_day TEXT", "invoice_delivery_method TEXT", "equivalence_surcharge_enabled INTEGER DEFAULT 0", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
    ["suppliers", ["active INTEGER DEFAULT 1", "contacts_json TEXT", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
    ["orders", ["unit_price REAL DEFAULT 0", "discount REAL DEFAULT 0", "vat REAL DEFAULT 21", "notes TEXT", "loading_notes TEXT", "driver_notes TEXT", "delivery_date TEXT", "address TEXT", "collection_point_id INTEGER", "prepared_by TEXT", "shipped_by TEXT", "delivered_by TEXT", "preparation_date TEXT", "shipping_date TEXT", "delivery_city TEXT", "urgent INTEGER DEFAULT 0", "created_by TEXT", "stock_alert INTEGER DEFAULT 0", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
    ["products", ["sku TEXT", "cost_price REAL DEFAULT 0", "category TEXT", "format TEXT", "unit TEXT", "vat REAL DEFAULT 21", "stock_reserved REAL DEFAULT 0", "active INTEGER DEFAULT 1", "product_status TEXT DEFAULT 'Activo'", "min_stock REAL DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
    ["delivery_notes", ["created_at TEXT", "updated_at TEXT", "deleted INTEGER DEFAULT 0"]],
    ["invoices", ["issue_date TEXT", "due_date TEXT", "client_name_snapshot TEXT", "client_legal_name_snapshot TEXT", "client_tax_id_snapshot TEXT", "client_billing_address_snapshot TEXT", "client_billing_city_snapshot TEXT", "client_delivery_address_snapshot TEXT", "client_delivery_city_snapshot TEXT", "client_email_snapshot TEXT", "client_phone_snapshot TEXT", "customer_snapshot_json TEXT", "created_at TEXT", "updated_at TEXT", "deleted INTEGER DEFAULT 0"]],
    ["payments", ["status TEXT DEFAULT 'Aplicado'", "voided_at TEXT", "voided_by TEXT", "void_reason TEXT", "reversal_of_id INTEGER", "deleted INTEGER DEFAULT 0", "created_at TEXT", "updated_at TEXT"]],
    ["notes", ["deleted INTEGER DEFAULT 0", "updated_at TEXT"]],
  ]) {
    for (const column of columns) { try { db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column}`).run(); } catch {} }
  }
}
// Las facturas deben conservar los datos con los que se emitieron aunque la
// ficha viva del cliente se archive o se modifique posteriormente.
try {
  db.exec(`
    UPDATE invoices
    SET client_name_snapshot=COALESCE(NULLIF(TRIM(client_name_snapshot),''),(SELECT name FROM clients WHERE clients.id=invoices.client_id)),
        client_legal_name_snapshot=COALESCE(NULLIF(TRIM(client_legal_name_snapshot),''),(SELECT legal_name FROM clients WHERE clients.id=invoices.client_id)),
        client_tax_id_snapshot=COALESCE(NULLIF(TRIM(client_tax_id_snapshot),''),(SELECT tax_id FROM clients WHERE clients.id=invoices.client_id)),
        client_billing_address_snapshot=COALESCE(NULLIF(TRIM(client_billing_address_snapshot),''),(SELECT COALESCE(NULLIF(TRIM(billing_address),''),address) FROM clients WHERE clients.id=invoices.client_id)),
        client_billing_city_snapshot=COALESCE(NULLIF(TRIM(client_billing_city_snapshot),''),(SELECT COALESCE(NULLIF(TRIM(billing_city),''),city) FROM clients WHERE clients.id=invoices.client_id)),
        client_delivery_address_snapshot=COALESCE(NULLIF(TRIM(client_delivery_address_snapshot),''),(SELECT COALESCE(NULLIF(TRIM(o.address),''),NULLIF(TRIM(cp.address),''),NULLIF(TRIM(c.address),'')) FROM orders o LEFT JOIN collection_points cp ON cp.id=o.collection_point_id LEFT JOIN clients c ON c.id=o.client_id WHERE o.id=invoices.order_id)),
        client_delivery_city_snapshot=COALESCE(NULLIF(TRIM(client_delivery_city_snapshot),''),(SELECT COALESCE(NULLIF(TRIM(o.delivery_city),''),NULLIF(TRIM(cp.city),''),NULLIF(TRIM(c.city),'')) FROM orders o LEFT JOIN collection_points cp ON cp.id=o.collection_point_id LEFT JOIN clients c ON c.id=o.client_id WHERE o.id=invoices.order_id),''),
        client_email_snapshot=COALESCE(NULLIF(TRIM(client_email_snapshot),''),(SELECT email FROM clients WHERE clients.id=invoices.client_id)),
        client_phone_snapshot=COALESCE(NULLIF(TRIM(client_phone_snapshot),''),(SELECT phone FROM clients WHERE clients.id=invoices.client_id))
    WHERE CAST(COALESCE(invoices.deleted,0) AS INTEGER)=0
  `);
} catch {}
try { db.exec("UPDATE payments SET status=CASE WHEN voided_at IS NOT NULL OR status='Anulado' THEN 'Anulado' ELSE COALESCE(NULLIF(status,''),'Aplicado') END"); } catch {}
// Estas migraciones se repiten después de crear las tablas base para que también
// se apliquen en instalaciones antiguas donde el primer bloque aún no existía.
for (const [table, columns] of [["orders", ["preparation_date", "shipping_date", "delivery_city", "loading_notes", "driver_notes"]], ["shipments", ["preparation_date", "delivery_city", "driver_notes", "invoice_delivery_method"]]]) for (const column of columns) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`); } catch {} }
try { db.exec("UPDATE orders SET loading_notes=notes WHERE loading_notes IS NULL AND TRIM(COALESCE(notes,''))<>''"); } catch {}
try { db.exec("ALTER TABLE orders ADD COLUMN urgent INTEGER DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE shipments ADD COLUMN urgent INTEGER DEFAULT 0"); } catch {}
if (!remoteMode) {
  try { db.exec("UPDATE purchase_orders SET stock_applied_at=COALESCE(stock_applied_at,updated_at,order_date) WHERE status='Recibida' AND stock_applied_at IS NULL"); } catch {}
}
db.exec(
  `CREATE TABLE IF NOT EXISTS inventory_movements(id INTEGER PRIMARY KEY AUTOINCREMENT,product_id INTEGER NOT NULL,warehouse_id INTEGER, movement_type TEXT NOT NULL, quantity REAL DEFAULT 0, reference TEXT, movement_date TEXT DEFAULT CURRENT_DATE, notes TEXT);`,
);
try { db.exec("ALTER TABLE inventory_movements ADD COLUMN receipt_id INTEGER"); } catch {}
try { db.exec("ALTER TABLE inventory_movements ADD COLUMN stock_effect REAL"); } catch {}
for (const [table, columns] of [
  ["products", ["photo_name TEXT", "photo_mime TEXT", "photo_data TEXT", "photo_url TEXT", "photo_public_id TEXT", "photo_thumbnail_url TEXT", "photo_web_url TEXT", "photo_bytes INTEGER DEFAULT 0", "photo_width INTEGER DEFAULT 0", "photo_height INTEGER DEFAULT 0", "photo_format TEXT", "description TEXT", "category_code TEXT", "warehouse_id INTEGER", "preorder INTEGER DEFAULT 1", "product_tracking_code TEXT DEFAULT 'Sin seguimiento'", "inventory_valuation_method TEXT DEFAULT 'FIFO'", "last_direct_cost REAL DEFAULT 0", "markup_percent REAL DEFAULT 0", "margin_percent REAL DEFAULT 0", "accounting_product_group TEXT DEFAULT 'Mercaderías'", "accounting_vat_group TEXT DEFAULT '21%'", "inventory_register_group TEXT DEFAULT 'Mercaderías'", "created_at TEXT", "created_by TEXT", "family TEXT", "subfamily TEXT", "purchase_format TEXT", "sale_format TEXT", "cases_per_pallet REAL DEFAULT 0", "units_per_pallet REAL DEFAULT 0", "weight_kg REAL DEFAULT 0", "volume_m3 REAL DEFAULT 0", "warehouse_location TEXT", "picking_order INTEGER DEFAULT 0", "product_status TEXT DEFAULT 'Activo'", "primary_supplier_id INTEGER", "fixed_supplier INTEGER DEFAULT 0", "target_margin_percent REAL DEFAULT 0", "min_margin_percent REAL DEFAULT 0", "stock_min REAL DEFAULT 0", "stock_target REAL DEFAULT 0", "stock_safety REAL DEFAULT 0", "lot_tracking INTEGER DEFAULT 0", "expiry_tracking INTEGER DEFAULT 0", "returnable_packaging INTEGER DEFAULT 0", "tax_surcharge_percent REAL DEFAULT 0", "extra_tax_name TEXT", "extra_tax_percent REAL DEFAULT 0", "freight_cost REAL DEFAULT 0", "handling_cost REAL DEFAULT 0", "real_cost REAL DEFAULT 0"]],
  ["suppliers", ["tax_id TEXT", "contact TEXT", "payment_terms TEXT", "city TEXT", "latitude REAL", "longitude REAL", "geocoding_status TEXT DEFAULT 'Pendiente'", "minimum_order REAL DEFAULT 0", "transport_cost REAL DEFAULT 0", "lead_time_days INTEGER DEFAULT 0", "reliability_percent REAL DEFAULT 0", "promotions TEXT", "rappel_percent REAL DEFAULT 0", "active INTEGER DEFAULT 1", "external_code TEXT", "source_system TEXT", "source_warehouse_code TEXT", "source_created_at TEXT", "source_closed_at TEXT", "source_balance REAL DEFAULT 0", "source_overdue_balance REAL DEFAULT 0", "source_payments REAL DEFAULT 0"]],
  ["clients", ["city TEXT", "tax_id TEXT", "external_code TEXT", "source_system TEXT", "active INTEGER DEFAULT 1", "billing_address TEXT", "billing_city TEXT", "opening_time TEXT", "closing_time TEXT", "weekly_closed_day TEXT", "invoice_delivery_method TEXT", "equivalence_surcharge_enabled INTEGER DEFAULT 0", "latitude REAL", "longitude REAL", "geocoded_at TEXT", "geocoding_status TEXT DEFAULT 'Pendiente'", "payment_method_code TEXT", "payment_terms_code TEXT", "source_warehouse_code TEXT", "source_created_at TEXT", "source_closed_at TEXT", "source_balance REAL DEFAULT 0", "source_overdue_balance REAL DEFAULT 0", "source_sales REAL DEFAULT 0", "source_payments REAL DEFAULT 0"]],
  ["products", ["external_code TEXT", "source_system TEXT", "active INTEGER DEFAULT 1", "source_type TEXT", "source_substitute TEXT", "assembly_item INTEGER DEFAULT 0", "cost_adjusted INTEGER DEFAULT 0", "default_split_template TEXT", "source_supplier_code TEXT", "source_created_at TEXT", "source_closed_at TEXT"]],
  ["purchase_orders", ["title TEXT", "validation_status TEXT DEFAULT 'Pendiente de validar'", "request_id INTEGER", "supplier_ids TEXT", "comparison TEXT", "supplier_invoice_code TEXT", "invoice_date TEXT", "payment_terms_snapshot TEXT", "payment_due_date TEXT", "payment_status TEXT DEFAULT 'Pendiente'", "payment_paid_at TEXT", "payment_reference TEXT", "ocr_file_name TEXT", "ocr_extracted_text TEXT"]],
]) for (const column of columns) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); } catch {} }
for (const [table, columns] of [["suppliers", ["source_dataverse_matched INTEGER DEFAULT 0"]], ["invoices", ["vat REAL DEFAULT 21", "gtr_enabled INTEGER DEFAULT 1", "base_amount REAL DEFAULT 0", "vat_amount REAL DEFAULT 0", "equivalence_surcharge_enabled INTEGER DEFAULT 0", "equivalence_surcharge_amount REAL DEFAULT 0", "equivalence_surcharge_breakdown TEXT"]], ["delivery_notes", ["delivery_date TEXT", "carrier TEXT", "notes TEXT", "gtr_enabled INTEGER DEFAULT 1"]], ["invoice_lines", ["equivalence_surcharge_percent REAL DEFAULT 0", "equivalence_surcharge_amount REAL DEFAULT 0"]]]) {
  for (const column of columns) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); } catch {} }
}
// Horarios independientes de la dirección para planificar futuras rutas.
for (const [table, columns] of [["clients", ["opening_time TEXT", "closing_time TEXT", "weekly_closed_day TEXT", "invoice_delivery_method TEXT"]], ["collection_points", ["opening_time TEXT", "closing_time TEXT"]]]) {
  for (const column of columns) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); } catch {} }
}
// Conservamos los campos históricos de stock y rellenamos los nuevos umbrales
// para que las instalaciones antiguas entren directamente en el motor de compras.
// En Turso estas correcciones se ejecutan mediante la migración puntual; nunca
// durante el arranque de cada función serverless.
if (!remoteMode) {
try {
  db.exec("UPDATE products SET stock_min=COALESCE(NULLIF(stock_min,0),min_stock,0), stock_target=COALESCE(NULLIF(stock_target,0),COALESCE(min_stock,0)*2,0), stock_safety=COALESCE(stock_safety,0), real_cost=COALESCE(NULLIF(real_cost,0),cost_price,0)");
} catch {}
try {
  const defaultWarehouse = db.prepare("SELECT id FROM warehouses ORDER BY id LIMIT 1").get();
  const pendingSupplier = db.prepare("SELECT id FROM suppliers WHERE name=? LIMIT 1").get("Proveedor pendiente de completar");
  if (defaultWarehouse && pendingSupplier) db.exec(`UPDATE products SET sku=COALESCE(NULLIF(TRIM(sku),''),'AY-PENDIENTE-'||printf('%04d',id)), category=COALESCE(NULLIF(TRIM(category),''),'Sin clasificar'), description=COALESCE(NULLIF(TRIM(description),''),NULLIF(TRIM(name),''),'Sin descripción'), warehouse_id=COALESCE(warehouse_id,${Number(defaultWarehouse.id)}), supplier_id=COALESCE(supplier_id,${Number(pendingSupplier.id)}), primary_supplier_id=COALESCE(primary_supplier_id,${Number(pendingSupplier.id)}), preorder=COALESCE(preorder,1), product_tracking_code=CASE WHEN COALESCE(expiry_tracking,0)=1 THEN 'Lote y fecha de caducidad' WHEN COALESCE(lot_tracking,0)=1 THEN 'Seguimiento de lote' ELSE COALESCE(NULLIF(TRIM(product_tracking_code),''),'Sin seguimiento') END, inventory_valuation_method=COALESCE(NULLIF(TRIM(inventory_valuation_method),''),'FIFO'), last_direct_cost=CASE WHEN COALESCE(last_direct_cost,0)=0 THEN COALESCE(cost_price,0) ELSE last_direct_cost END, accounting_product_group=COALESCE(NULLIF(TRIM(accounting_product_group),''),'Mercaderías'), accounting_vat_group=COALESCE(NULLIF(TRIM(accounting_vat_group),''),CASE WHEN vat IS NOT NULL THEN printf('%g%%',vat) ELSE '21%' END), inventory_register_group=COALESCE(NULLIF(TRIM(inventory_register_group),''),'Mercaderías'), created_at=COALESCE(NULLIF(TRIM(created_at),''),CURRENT_TIMESTAMP)`);
} catch {}
try {
  // Completa registros antiguos con valores operativos razonables sin sustituir
  // nunca los datos que ya haya introducido la empresa.
  db.exec("UPDATE suppliers SET tax_id=COALESCE(NULLIF(tax_id,''),'B' || printf('%08d',id)), contact=COALESCE(NULLIF(contact,''),'Departamento comercial'), payment_terms=COALESCE(NULLIF(payment_terms,''),'30 días'), minimum_order=COALESCE(NULLIF(minimum_order,0),1), transport_cost=COALESCE(transport_cost,0), lead_time_days=COALESCE(NULLIF(lead_time_days,0),2), reliability_percent=COALESCE(NULLIF(reliability_percent,0),92), active=COALESCE(active,1)");
  db.exec("UPDATE products SET family=COALESCE(NULLIF(family,''),COALESCE(NULLIF(category,''),'Bebidas')), subfamily=COALESCE(NULLIF(subfamily,''),COALESCE(NULLIF(format,''),'Distribución')), purchase_format=COALESCE(NULLIF(purchase_format,''),COALESCE(NULLIF(format,''),'caja')), sale_format=COALESCE(NULLIF(sale_format,''),COALESCE(NULLIF(unit,''),'unidad')), units_per_case=COALESCE(NULLIF(units_per_case,0),1), cases_per_pallet=COALESCE(NULLIF(cases_per_pallet,0),40), units_per_pallet=COALESCE(NULLIF(units_per_pallet,0),COALESCE(NULLIF(units_per_case,0),1)*COALESCE(NULLIF(cases_per_pallet,0),40)), warehouse_location=COALESCE(NULLIF(warehouse_location,''),'Almacén central · Pasillo 01'), product_status=COALESCE(NULLIF(product_status,''),'Activo'), stock_min=COALESCE(NULLIF(stock_min,0),NULLIF(min_stock,0),10), stock_target=COALESCE(NULLIF(stock_target,0),MAX(COALESCE(NULLIF(min_stock,0),10)*2,COALESCE(stock,0)+10)), stock_safety=COALESCE(NULLIF(stock_safety,0),5), target_margin_percent=COALESCE(NULLIF(target_margin_percent,0),30), min_margin_percent=COALESCE(NULLIF(min_margin_percent,0),18), real_cost=COALESCE(NULLIF(real_cost,0),COALESCE(cost_price,0)+COALESCE(freight_cost,0)+COALESCE(handling_cost,0)), tax_surcharge_percent=COALESCE(tax_surcharge_percent,0), extra_tax_percent=COALESCE(extra_tax_percent,0)");
} catch {}
}
if (!remoteMode) {
// Normaliza ubicaciones históricas al formato de picking: una zona (A-Z) y una
// posición de tres cifras. Las posiciones ya válidas se conservan.
try {
  const pickingRows = db.prepare("SELECT id, warehouse_location, picking_order FROM products ORDER BY id").all();
  const validLocation = /^([A-Z])-(?:0*)?([1-9]|[1-9]\d|[1-9]\d\d|200)$/;
  const used = new Set();
  for (const row of pickingRows) {
    const match = String(row.warehouse_location || "").trim().toUpperCase().match(validLocation);
    if (match) used.add((match[1].charCodeAt(0) - 65) * 200 + Number(match[2]));
  }
  const updates = [];
  let next = 1;
  for (const row of pickingRows) {
    const current = String(row.warehouse_location || "").trim().toUpperCase().match(validLocation);
    if (current) {
      const order = (current[1].charCodeAt(0) - 65) * 200 + Number(current[2]);
      const normalized = current[1] + "-" + String(Number(current[2])).padStart(3, "0");
      if (Number(row.picking_order || 0) !== order || String(row.warehouse_location || "") !== normalized) updates.push({ sql: "UPDATE products SET warehouse_location=?, picking_order=? WHERE id=?", args: [normalized, order, row.id] });
      continue;
    }
    while (used.has(next)) next += 1;
    if (next > 26 * 200) break;
    const zone = String.fromCharCode(65 + Math.floor((next - 1) / 200));
    const position = ((next - 1) % 200) + 1;
    updates.push({ sql: "UPDATE products SET warehouse_location=?, picking_order=? WHERE id=?", args: [zone + "-" + String(position).padStart(3, "0"), next, row.id] });
    used.add(next);
    next += 1;
  }
  if (updates.length) {
    const ids = updates.map((update) => Number(update.args[2])).join(",");
    const locations = updates.map((update) => "WHEN " + Number(update.args[2]) + " THEN '" + String(update.args[0]).replaceAll("'", "''") + "'").join(" ");
    const orders = updates.map((update) => "WHEN " + Number(update.args[2]) + " THEN " + Number(update.args[1])).join(" ");
    db.exec("UPDATE products SET warehouse_location=CASE id " + locations + " ELSE warehouse_location END, picking_order=CASE id " + orders + " ELSE picking_order END WHERE id IN (" + ids + ")");
  }
} catch {}
}
for (const column of ["order_id", "shipment_id", "client_id", "created_by"]) {
  try { db.exec(`ALTER TABLE inventory_movements ADD COLUMN ${column} TEXT`); } catch {}
}
for (const column of ["order_id", "delivery_note_id"]) { try { db.exec(`ALTER TABLE invoices ADD COLUMN ${column} INTEGER`); } catch {} }
// Metadatos para que el asistente pueda localizar de forma segura los registros que él mismo creó.
for (const statement of [
  "ALTER TABLE products ADD COLUMN created_at TEXT",
  "ALTER TABLE products ADD COLUMN created_by TEXT",
]) {
  try { db.exec(statement); } catch {}
}
db.exec(
  `CREATE TABLE IF NOT EXISTS shipments(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,order_id INTEGER,delivery_note_id INTEGER,client_id INTEGER,carrier TEXT,status TEXT DEFAULT 'Preparando',prepared_at TEXT,preparation_closed_at TEXT,preparation_closed_by TEXT,shipped_at TEXT,expected_delivery_at TEXT,delivered_at TEXT,address TEXT,tracking TEXT,packages INTEGER DEFAULT 1,incidents TEXT,invoice_delivery_method TEXT);`,
);
for (const column of ["deleted INTEGER DEFAULT 0", "deleted_at TEXT", "deleted_by TEXT", "collection_point_id INTEGER", "prepared_by TEXT", "preparation_closed_at TEXT", "preparation_closed_by TEXT", "shipped_by TEXT", "delivered_by TEXT", "delivery_city TEXT", "preparation_date TEXT", "urgent INTEGER DEFAULT 0", "public_tracking_token TEXT"]) {
  try { db.exec(`ALTER TABLE shipments ADD COLUMN ${column}`); } catch {}
}
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
  for (const column of ["deleted INTEGER DEFAULT 0", "deleted_at TEXT", "deleted_by TEXT", "collection_point_id INTEGER", "prepared_by TEXT", "preparation_closed_at TEXT", "preparation_closed_by TEXT", "shipped_by TEXT", "delivered_by TEXT", "delivery_city TEXT", "preparation_date TEXT", "urgent INTEGER DEFAULT 0", "public_tracking_token TEXT"]) {
    try { db.prepare(`ALTER TABLE shipments ADD COLUMN ${column}`).run(); } catch {}
  }
  for (const column of ["origin_address TEXT", "departure_at TEXT", "delivery_window_start TEXT", "delivery_window_end TEXT", "notes TEXT", "driver_notes TEXT", "preparation_started_at TEXT", "preparation_started_by TEXT", "preparation_closed_at TEXT", "preparation_closed_by TEXT", "stock_released_at TEXT", "stock_released_by TEXT", "delivery_signature_data TEXT", "delivery_recipient_name TEXT", "delivery_signature_status TEXT", "delivery_signature_at TEXT", "delivery_signature_by TEXT", "delivery_signature_note TEXT", "delivery_attachments_json TEXT", "payment_received_status TEXT", "payment_received_amount REAL DEFAULT 0", "payment_received_method TEXT", "payment_received_reference TEXT", "payment_received_note TEXT", "payment_received_at TEXT", "payment_received_by TEXT", "payment_received_attachments_json TEXT"]) {
    try { db.prepare(`ALTER TABLE shipments ADD COLUMN ${column}`).run(); } catch {}
  }
}
for (const column of ["origin_address", "departure_at", "delivery_window_start", "delivery_window_end", "notes", "driver_notes", "invoice_delivery_method", "preparation_started_at", "preparation_started_by", "preparation_closed_at", "preparation_closed_by", "stock_released_at", "stock_released_by", "delivery_signature_data", "delivery_recipient_name", "delivery_signature_status", "delivery_signature_at", "delivery_signature_by", "delivery_signature_note", "delivery_attachments_json", "payment_received_status", "payment_received_amount", "payment_received_method", "payment_received_reference", "payment_received_note", "payment_received_at", "payment_received_by", "payment_received_attachments_json"]) {
  try { db.exec(`ALTER TABLE shipments ADD COLUMN ${column} TEXT`); } catch {}
}
try { db.exec("ALTER TABLE shipments ADD COLUMN urgent INTEGER DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE shipments ADD COLUMN public_tracking_token TEXT"); } catch {}
if (!remoteMode) {
  try {
    const missingTrackingTokens = db.prepare("SELECT id FROM shipments WHERE public_tracking_token IS NULL OR TRIM(public_tracking_token)=''").all();
    const assignTrackingToken = db.prepare("UPDATE shipments SET public_tracking_token=? WHERE id=?");
    for (const shipment of missingTrackingTokens) assignTrackingToken.run(randomBytes(24).toString("base64url"), Number(shipment.id));
  } catch {}
}
db.exec(
  `CREATE TABLE IF NOT EXISTS order_lines(id INTEGER PRIMARY KEY AUTOINCREMENT,order_id INTEGER NOT NULL,product_id INTEGER NOT NULL,quantity REAL DEFAULT 0,unit_price REAL DEFAULT 0,discount REAL DEFAULT 0,vat REAL DEFAULT 21,amount REAL DEFAULT 0,barcode_scanned_code TEXT,barcode_scan_status TEXT DEFAULT 'pending',barcode_scanned_at TEXT,barcode_scanned_by TEXT);CREATE TABLE IF NOT EXISTS quote_lines(id INTEGER PRIMARY KEY AUTOINCREMENT,quote_id INTEGER NOT NULL,product_id INTEGER NOT NULL,quantity REAL DEFAULT 0,unit_price REAL DEFAULT 0,discount REAL DEFAULT 0,vat REAL DEFAULT 21,amount REAL DEFAULT 0);CREATE TABLE IF NOT EXISTS delivery_note_lines(id INTEGER PRIMARY KEY AUTOINCREMENT,delivery_note_id INTEGER NOT NULL,product_id INTEGER NOT NULL,quantity REAL DEFAULT 0);CREATE TABLE IF NOT EXISTS invoice_lines(id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id INTEGER NOT NULL,product_id INTEGER NOT NULL,quantity REAL DEFAULT 0,unit_price REAL DEFAULT 0,discount REAL DEFAULT 0,vat REAL DEFAULT 21,amount REAL DEFAULT 0);`,
);
for (const [table, columns] of [["delivery_note_lines", ["description TEXT", "unit_price REAL DEFAULT 0", "vat REAL DEFAULT 21", "amount REAL DEFAULT 0", "line_type TEXT", "accounting_account TEXT"]], ["invoice_lines", ["description TEXT", "line_type TEXT", "accounting_account TEXT", "equivalence_surcharge_percent REAL DEFAULT 0", "equivalence_surcharge_amount REAL DEFAULT 0"]]]) {
  for (const column of columns) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); } catch {} }
}
// Snapshots para que el histórico siga legible aunque sus fichas maestras se
// archiven o eliminen; poblar primero lo que todavía puede recuperarse.
for (const [table, columns] of [
  ["delivery_notes", ["client_name_snapshot TEXT"]],
  ["shipments", ["client_name_snapshot TEXT"]],
  ["delivery_note_lines", ["product_name_snapshot TEXT"]],
  ["order_lines", ["product_name_snapshot TEXT"]],
]) for (const column of columns) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); } catch {} }
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
  for (const [table, columns] of [["delivery_notes", ["client_name_snapshot TEXT"]], ["shipments", ["client_name_snapshot TEXT"]], ["returns", ["client_name_snapshot TEXT", "product_name_snapshot TEXT"]], ["delivery_note_lines", ["product_name_snapshot TEXT"]], ["order_lines", ["product_name_snapshot TEXT"]]]) {
    for (const column of columns) { try { db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column}`).run(); } catch {} }
  }
}
try { db.exec(`
  UPDATE delivery_notes
     SET client_name_snapshot=COALESCE(NULLIF(TRIM(client_name_snapshot),''),(SELECT name FROM clients WHERE clients.id=delivery_notes.client_id))
   WHERE client_name_snapshot IS NULL OR TRIM(client_name_snapshot)='';
  UPDATE shipments
     SET client_name_snapshot=COALESCE(NULLIF(TRIM(client_name_snapshot),''),(SELECT name FROM clients WHERE clients.id=shipments.client_id),(SELECT c.name FROM orders o JOIN clients c ON c.id=o.client_id WHERE o.id=shipments.order_id))
   WHERE client_name_snapshot IS NULL OR TRIM(client_name_snapshot)='';
  UPDATE returns
     SET client_name_snapshot=COALESCE(NULLIF(TRIM(client_name_snapshot),''),(SELECT name FROM clients WHERE clients.id=returns.client_id),(SELECT i.client_name_snapshot FROM invoices i WHERE i.id=returns.invoice_id),(SELECT c.name FROM shipments s JOIN clients c ON c.id=s.client_id WHERE s.id=returns.shipment_id)),
         product_name_snapshot=COALESCE(NULLIF(TRIM(product_name_snapshot),''),(SELECT name FROM products WHERE products.id=returns.product_id),(SELECT ol.product_name_snapshot FROM order_lines ol WHERE ol.id=returns.order_line_id))
   WHERE client_name_snapshot IS NULL OR TRIM(client_name_snapshot)='' OR product_name_snapshot IS NULL OR TRIM(product_name_snapshot)='';
  UPDATE delivery_note_lines
     SET product_name_snapshot=COALESCE(NULLIF(TRIM(product_name_snapshot),''),(SELECT name FROM products WHERE products.id=delivery_note_lines.product_id))
   WHERE product_name_snapshot IS NULL OR TRIM(product_name_snapshot)='';
  UPDATE order_lines
     SET product_name_snapshot=COALESCE(NULLIF(TRIM(product_name_snapshot),''),(SELECT name FROM products WHERE products.id=order_lines.product_id))
   WHERE product_name_snapshot IS NULL OR TRIM(product_name_snapshot)='';
`); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS invoice_orders(id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id INTEGER NOT NULL,order_id INTEGER NOT NULL,UNIQUE(invoice_id,order_id));`);
db.exec(`CREATE TABLE IF NOT EXISTS invoice_delivery_notes(id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id INTEGER NOT NULL,delivery_note_id INTEGER NOT NULL,UNIQUE(invoice_id,delivery_note_id));`);
// Keep document relations as history: after an invoice is annulled, the same
// order or delivery note can be invoiced again without erasing the old link.
function removeUniqueDocumentRelation(table, relationColumn) {
  try {
    const uniqueIndexes = db.prepare(`PRAGMA index_list('${table}')`).all().filter((index) => Number(index.unique) === 1);
    const hasSingleColumnUnique = uniqueIndexes.some((index) => {
      const columns = db.prepare(`PRAGMA index_info('${String(index.name).replaceAll("'", "''")}')`).all().map((column) => String(column.name || ""));
      return columns.length === 1 && columns[0] === relationColumn;
    });
    if (!hasSingleColumnUnique) return;
    const temporary = `${table}_billing_history_migration`;
    db.exec(`DROP TABLE IF EXISTS ${temporary}; CREATE TABLE ${temporary}(id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id INTEGER NOT NULL,${relationColumn} INTEGER NOT NULL,UNIQUE(invoice_id,${relationColumn})); INSERT OR IGNORE INTO ${temporary}(id,invoice_id,${relationColumn}) SELECT id,invoice_id,${relationColumn} FROM ${table}; DROP TABLE ${table}; ALTER TABLE ${temporary} RENAME TO ${table};`);
  } catch (error) {
    console.error(`No se pudo actualizar la relación histórica ${table}:`, error?.message || error);
    throw error;
  }
}
removeUniqueDocumentRelation("invoice_orders", "order_id");
removeUniqueDocumentRelation("invoice_delivery_notes", "delivery_note_id");
// Estas cachés se inicializan antes de la reconciliación de arranque porque
// el recálculo de facturas puede invalidarlas durante esa primera pasada.
const readCache = new Map();
const schemaColumnsCache = new Map();
if (!remoteMode) {
  try { db.exec("INSERT OR IGNORE INTO invoice_orders(invoice_id,order_id) SELECT id,order_id FROM invoices WHERE order_id IS NOT NULL"); } catch {}
}
// Repara automáticamente el estado derivado de las facturas al arrancar. Los
// cobros son un registro financiero inmutable: si falta su factura relacionada
// no se borra el cobro, se anula y se deja trazabilidad para no contaminar los
// totales ni la pantalla de cobros. Se ejecuta después de crear invoice_orders,
// porque el recálculo también sincroniza el estado del pedido relacionado.
try {
  const now = new Date().toISOString();
  const orphanPayments = db.prepare(`
    SELECT p.id,p.invoice_id,p.amount
    FROM payments p
    LEFT JOIN invoices i ON i.id=p.invoice_id
    WHERE CAST(COALESCE(p.deleted,0) AS INTEGER)=0
      AND p.invoice_id IS NOT NULL
      AND i.id IS NULL
      AND COALESCE(p.status,'Aplicado')<>'Anulado'
      AND p.voided_at IS NULL
  `).all();
  for (const payment of orphanPayments) {
    db.prepare("UPDATE payments SET status='Anulado',voided_at=?,voided_by=?,void_reason=?,updated_at=? WHERE id=?").run(
      now,
      "Sistema",
      "Anulado automáticamente: la factura asociada ya no existe",
      now,
      Number(payment.id),
    );
    recordAudit("Sistema", "SYSTEM", `payments/${Number(payment.id)}/void`, "Anular cobro huérfano", JSON.stringify({ payment_id: Number(payment.id), invoice_id: Number(payment.invoice_id), amount: Number(payment.amount || 0) }));
  }
  const invoiceLineDeletedFilter = hasColumn("invoice_lines", "deleted") ? "CAST(COALESCE(l.deleted,0) AS INTEGER)=0 AND" : "";
  const invoiceLineActiveCondition = hasColumn("invoice_lines", "deleted") ? " AND CAST(COALESCE(l.deleted,0) AS INTEGER)=0" : "";
  const invoiceGtrDeletedFilter = hasColumn("invoice_lines", "deleted") ? "CAST(COALESCE(g.deleted,0) AS INTEGER)=0 AND" : "";
  const openInvoicesMissingGtr = db.prepare(`
    SELECT i.id,i.amount,i.base_amount,COALESCE(SUM(CASE WHEN p.id IS NOT NULL
      AND CAST(COALESCE(p.deleted,0) AS INTEGER)=0
      AND COALESCE(p.status,'Aplicado')<>'Anulado'
      AND p.voided_at IS NULL THEN p.amount ELSE 0 END),0) paid_amount
    FROM invoices i
    LEFT JOIN payments p ON p.invoice_id=i.id
    WHERE CAST(COALESCE(i.deleted,0) AS INTEGER)=0
      AND COALESCE(i.status,'Pendiente') NOT IN ('Anulada','Proforma','Cobrada','Pagada')
      AND COALESCE(i.gtr_enabled,1)=1
      AND (EXISTS(SELECT 1 FROM invoice_lines l WHERE l.invoice_id=i.id AND ${invoiceLineDeletedFilter} COALESCE(l.line_type,'')<>'GTR')
        OR NOT EXISTS(SELECT 1 FROM invoice_lines l WHERE l.invoice_id=i.id${invoiceLineActiveCondition}))
      AND NOT EXISTS(SELECT 1 FROM invoice_lines g LEFT JOIN products gp ON gp.id=g.product_id WHERE g.invoice_id=i.id AND ${invoiceGtrDeletedFilter} (g.line_type='GTR' OR gp.sku='GTR-SERVICIO'))
    GROUP BY i.id
    HAVING COALESCE(SUM(CASE WHEN p.id IS NOT NULL
      AND CAST(COALESCE(p.deleted,0) AS INTEGER)=0
      AND COALESCE(p.status,'Aplicado')<>'Anulado'
      AND p.voided_at IS NULL THEN p.amount ELSE 0 END),0) < MAX(i.amount)-0.01
  `).all();
  for (const invoice of openInvoicesMissingGtr) {
    const previousAmount = Number(invoice.amount || 0);
    ensureLegacyInvoiceBaseLine(invoice);
    appendGtrInvoiceLine(Number(invoice.id));
    const totals = recalculateInvoiceTax(Number(invoice.id), "Sistema");
    markInvoicePdfStale(Number(invoice.id));
    recordAudit("Sistema", "SYSTEM", `invoices/${Number(invoice.id)}/gtr`, "Regularizar GTR en factura abierta", JSON.stringify({ invoice_id: Number(invoice.id), previous_amount: previousAmount, amount: Number(totals?.amount || 0), paid_amount: Number(invoice.paid_amount || 0), gtr_base: 1.17, gtr_vat: 21, accounting_account: "70500000" }));
  }
  if (openInvoicesMissingGtr.length) {
    invalidateReadCache("invoice_lines");
    invalidateReadCache("invoices");
  }
  const invoiceRows = db.prepare(`
    SELECT i.id,i.amount,i.status,i.due_date,
      COALESCE(SUM(CASE WHEN p.id IS NOT NULL
        AND CAST(COALESCE(p.deleted,0) AS INTEGER)=0
        AND COALESCE(p.status,'Aplicado')<>'Anulado'
        AND p.voided_at IS NULL
        THEN p.amount ELSE 0 END),0) AS paid_amount
    FROM invoices i
    LEFT JOIN payments p ON p.invoice_id=i.id
    WHERE CAST(COALESCE(i.deleted,0) AS INTEGER)=0
      AND COALESCE(i.status,'')<>'Anulada'
    GROUP BY i.id
  `).all();
  const today = new Date().toISOString().slice(0, 10);
  for (const invoice of invoiceRows) {
    const paid = Number(invoice.paid_amount || 0);
    const total = Math.max(0, Number(invoice.amount || 0));
    const dueDate = String(invoice.due_date || '').slice(0, 10);
    const nextStatus = paid > 0 && paid + 0.01 < total
      ? 'Parcial'
      : total > 0 && paid + 0.01 >= total
        ? 'Cobrada'
        : dueDate && dueDate < today
          ? 'Vencida'
          : 'Pendiente';
    if (String(invoice.status || '') !== nextStatus) {
      db.prepare('UPDATE invoices SET status=?,updated_at=? WHERE id=?').run(nextStatus, now, Number(invoice.id));
      recordAudit('Sistema', 'SYSTEM', `invoices/${Number(invoice.id)}/payment-status`, 'Recalcular estado de cobro', JSON.stringify({ invoice_id: Number(invoice.id), previous_status: invoice.status || 'Pendiente', status: nextStatus, paid, total }));
    }
    try { syncOrderStatusFromInvoice(Number(invoice.id)); } catch {}
  }
} catch (error) {
  console.error("No se pudieron reconciliar facturas y cobros al iniciar el CRM:", error);
}
for (const column of [
  "pdf_public_id TEXT",
  "pdf_url TEXT",
  "pdf_bytes INTEGER DEFAULT 0",
  "pdf_sha256 TEXT",
  "pdf_generated_at TEXT",
  "pdf_status TEXT DEFAULT 'Pendiente'",
  "share_token TEXT",
  "pdf_email_sent_at TEXT",
  "pdf_email_to TEXT",
  "pdf_email_status TEXT",
]) {
  try { db.exec(`ALTER TABLE invoices ADD COLUMN ${column}`); } catch {}
}
// El adaptador remoto omite las migraciones DDL generales durante el arranque
// para no ralentizar cada función serverless. Estas columnas son necesarias
// para que las facturas puedan conservar su PDF y su enlace seguro en Turso,
// así que las aplicamos explícitamente una sola vez por instancia fría.
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
  for (const column of [
    "pdf_public_id TEXT",
    "pdf_url TEXT",
    "pdf_bytes INTEGER DEFAULT 0",
    "pdf_sha256 TEXT",
    "pdf_generated_at TEXT",
    "pdf_status TEXT DEFAULT 'Pendiente'",
    "share_token TEXT",
    "pdf_email_sent_at TEXT",
    "pdf_email_to TEXT",
    "pdf_email_status TEXT",
  ]) {
    try { db.prepare(`ALTER TABLE invoices ADD COLUMN ${column}`).run(); } catch {}
  }
  try { db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_share_token ON invoices(share_token) WHERE share_token IS NOT NULL").run(); } catch {}
}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_share_token ON invoices(share_token) WHERE share_token IS NOT NULL"); } catch {}
for (const table of ["orders", "quotes", "delivery_notes"]) {
  for (const column of [
    "pdf_public_id TEXT",
    "pdf_url TEXT",
    "pdf_bytes INTEGER DEFAULT 0",
    "pdf_sha256 TEXT",
    "pdf_generated_at TEXT",
    "pdf_status TEXT DEFAULT 'Pendiente'",
    "share_token TEXT",
  ]) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); } catch {}
  }
}
// Igual que en facturas, el adaptador Turso no ejecuta DDL genérico durante el
// arranque; estas columnas se aplican de forma explícita en la primera instancia.
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
  for (const table of ["orders", "quotes", "delivery_notes"]) {
    for (const column of [
      "pdf_public_id TEXT",
      "pdf_url TEXT",
      "pdf_bytes INTEGER DEFAULT 0",
      "pdf_sha256 TEXT",
      "pdf_generated_at TEXT",
      "pdf_status TEXT DEFAULT 'Pendiente'",
      "share_token TEXT",
    ]) {
      try { db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column}`).run(); } catch {}
    }
    try { db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_share_token ON ${table}(share_token) WHERE share_token IS NOT NULL`).run(); } catch {}
  }
}
for (const table of ["orders", "quotes", "delivery_notes"]) {
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_share_token ON ${table}(share_token) WHERE share_token IS NOT NULL`); } catch {}
}
// El adaptador remoto no ejecuta las migraciones DDL genéricas del arranque.
// Estas columnas se aplican explícitamente también en Turso.
if (remoteMode && process.env.RUN_REMOTE_MIGRATIONS === "1") {
for (const [table, columns] of [["clients", ["opening_time TEXT", "closing_time TEXT", "weekly_closed_day TEXT", "invoice_delivery_method TEXT"]], ["collection_points", ["opening_time TEXT", "closing_time TEXT"]], ["delivery_route_stops", ["opening_time TEXT", "closing_time TEXT", "load_confirmed INTEGER DEFAULT 0", "driver_notes TEXT", "invoice_delivery_method TEXT"]], ["orders", ["loading_notes TEXT", "driver_notes TEXT"]], ["shipments", ["driver_notes TEXT", "invoice_delivery_method TEXT"]], ["order_lines", ["barcode_scanned_code TEXT", "barcode_scan_status TEXT DEFAULT 'pending'", "barcode_scanned_at TEXT", "barcode_scanned_by TEXT"]]]) {
    for (const column of columns) { try { db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column}`).run(); } catch {} }
  }
}
// Los pedidos que ya estaban preparados antes de implantar el cierre explícito
// se consideran cerrados para no desaparecer de la carga de vehículos.
try { db.prepare("UPDATE shipments SET preparation_closed_at=COALESCE(preparation_closed_at,prepared_at,updated_at),preparation_closed_by=COALESCE(preparation_closed_by,prepared_by,'Migración') WHERE status IN ('Preparado','Preparado con incidencia') AND preparation_closed_at IS NULL").run(); } catch {}
for (const column of ["quantity_requested", "quantity_unit", "units_factor"]) { try { db.exec(`ALTER TABLE order_lines ADD COLUMN ${column} TEXT`); } catch {} }
for (const column of ["lot_id INTEGER", "lot_code TEXT", "expiry_date TEXT"]) { try { db.exec(`ALTER TABLE order_lines ADD COLUMN ${column}`); } catch {} }
try { db.exec("ALTER TABLE order_lines ADD COLUMN prepared INTEGER DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE order_lines ADD COLUMN prepared_quantity REAL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE order_lines ADD COLUMN preparation_status TEXT DEFAULT 'Pendiente'"); } catch {}
for (const column of ["incident_resolution", "incident_resolved_at", "incident_resolved_by"]) { try { db.exec(`ALTER TABLE order_lines ADD COLUMN ${column} TEXT`); } catch {} }
for (const column of ["barcode_scanned_code TEXT", "barcode_scan_status TEXT DEFAULT 'pending'", "barcode_scanned_at TEXT", "barcode_scanned_by TEXT"]) { try { db.exec(`ALTER TABLE order_lines ADD COLUMN ${column}`); } catch {} }
const orderLineLotsTableSql = "CREATE TABLE IF NOT EXISTS order_line_lots(id INTEGER PRIMARY KEY AUTOINCREMENT,order_line_id INTEGER NOT NULL,lot_id INTEGER,lot_code TEXT,expiry_date TEXT,quantity REAL DEFAULT 0,created_at TEXT,updated_at TEXT)";
if (remoteMode && typeof db.batch === "function") db.batch([{ sql: orderLineLotsTableSql }]);
else db.exec(`${orderLineLotsTableSql};`);
// Recupera las indicaciones de pedidos antiguos en sus notas de carga cuando
// estas se crearon con el texto genérico anterior. La condición evita tocar
// anotaciones que el almacén ya haya escrito manualmente.
try {
  const legacyShipmentNotes = db.prepare("SELECT s.id,s.urgent,o.notes FROM shipments s JOIN orders o ON o.id=s.order_id WHERE TRIM(COALESCE(o.notes,''))<>'' AND TRIM(COALESCE(s.notes,'')) IN ('', 'Preparación pendiente de revisión.', 'Nota de carga creada desde el pedido.')").all();
  const updateLegacyShipmentNotes = db.prepare("UPDATE shipments SET notes=? WHERE id=?");
  for (const shipment of legacyShipmentNotes) {
    const notes = [
      Number(shipment.urgent || 0) === 1 ? "PEDIDO URGENTE · Revisar todas las líneas antes de preparar." : "",
      String(shipment.notes || "").trim(),
    ].filter(Boolean).join("\n");
    if (notes) updateLegacyShipmentNotes.run(notes, Number(shipment.id));
  }
} catch {}
if (!db.prepare("SELECT COUNT(*) n FROM users").get().n) {
  db.prepare("INSERT INTO users(username,password,role) VALUES(?,?,?)").run(
    "Luis",
    "Temporal2026",
    "admin",
  );
  db.prepare("INSERT INTO users(username,password,role) VALUES(?,?,?)").run(
    "Jose",
    "Temporal2026",
    "user",
  );
}
try { db.exec("ALTER TABLE users ADD COLUMN permissions TEXT DEFAULT '[]'"); } catch {}
if (!remoteMode) db.prepare("UPDATE users SET role='admin', permissions='*' WHERE username IN ('Luis','Jose')").run();
const tables = new Set([
  "suppliers",
  "purchase_orders",
  "purchase_order_lines",
  "supplier_product_aliases",
  "supplier_recurrent_items",
  "purchase_order_observations",
  "goods_receipts",
  "goods_receipt_lines",
  "goods_receipt_incidents",
  "notes",
  "document_templates",
  "returns",
  "warehouses",
  "delivery_notes",
  "payments",
  "clients",
  "products",
  "orders",
  "quotes",
  "invoices",
  "order_lines",
  "order_line_lots",
  "quote_lines",
  "delivery_note_lines",
  "invoice_lines",
  "inventory_movements",
  "shipments",
  "audit_logs",
  "scheduled_tasks",
  "collection_points",
  "expenses",
  "ocr_documents",
  "web_registrations",
  "web_promotions",
  "whatsapp_messages",
  "product_price_history",
  "product_suppliers",
  "product_lots",
  "product_equivalents",
  "purchase_suggestions",
  "purchase_requests",
  "purchase_request_offers",
  "import_batches",
  "import_records",
  "delivery_routes",
  "delivery_route_stops",
  "delivery_route_positions",
  "driver_daily_closures",
  "vehicles",
  "vehicle_trips",
  "vehicle_refuels",
  "vehicle_maintenance",
  "users",
]);
const backupTables = [...tables];
const backupReplacer = (_key, value) => {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { __backup_type: "base64", value: Buffer.from(value).toString("base64") };
  return value;
};
const backupReviver = (_key, value) => value && value.__backup_type === "base64" ? Buffer.from(value.value, "base64") : value;
function buildBackupSnapshot(actor = "Sistema") {
  const tableData = {};
  const skippedTables = [];
  for (const table of backupTables) {
    try { tableData[table] = db.prepare(`SELECT * FROM ${table}`).all(); }
    catch { tableData[table] = []; skippedTables.push(table); }
  }
  return {
    format: "excluvas-turso-backup",
    version: 2,
    created_at: new Date().toISOString(),
    created_by: actor,
    source: remoteMode ? "Turso" : "SQLite local",
    tables: tableData,
    skipped_tables: skippedTables,
  };
}
function encodeBackupSnapshot(snapshot) {
  const json = JSON.stringify(snapshot, backupReplacer);
  const compressed = gzipSync(Buffer.from(json));
  return { json, data: compressed.toString("base64"), checksum: createHash("sha256").update(compressed).digest("hex"), size: compressed.length };
}
function decodeBackupSnapshot(data) {
  const compressed = Buffer.from(String(data || ""), "base64");
  return JSON.parse(gunzipSync(compressed).toString("utf8"), backupReviver);
}
function createBackupSnapshot(actor = "Sistema") {
  const snapshot = buildBackupSnapshot(actor);
  const encoded = encodeBackupSnapshot(snapshot);
  const now = new Date().toISOString();
  const code = `BKP-${now.replace(/[-:TZ.]/g, "").slice(0, 14)}-${String(Date.now()).slice(-5)}`;
  const counts = Object.fromEntries(Object.entries(snapshot.tables).map(([table, rows]) => [table, rows.length]));
  const result = db.prepare("INSERT INTO backup_snapshots(code,created_at,created_by,source,tables_json,data_base64,checksum,status,size_bytes) VALUES(?,?,?,?,?,?,?,?,?)").run(code, now, actor, remoteMode ? "Turso" : "SQLite local", JSON.stringify(counts), encoded.data, encoded.checksum, "Disponible", encoded.size);
  return { id: Number(result.lastInsertRowid), code, created_at: now, checksum: encoded.checksum, size_bytes: encoded.size, tables: counts };
}
function haversineKm(aLat, aLon, bLat, bLon) {
  const rad = (value) => Number(value) * Math.PI / 180;
  const dLat = rad(bLat - aLat), dLon = rad(bLon - aLon);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
async function searchGeocodingSuggestions(address, city, limit = 1) {
  const normalizedAddress = String(address || "").trim();
  const normalizedCity = String(city || "").trim();
  if (!normalizedAddress && !normalizedCity) return [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const query = encodeURIComponent([normalizedAddress, normalizedCity, "España"].filter(Boolean).join(", "));
    const response = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=es&limit=${Math.max(1, Math.min(5, Number(limit) || 1))}&q=${query}`, {
      signal: controller.signal,
      headers: { Accept: "application/json", "User-Agent": "ExclusivasInteligentesCRM/2.0 (+https://crm.desarrolladormadrid.com)" },
    });
    if (!response.ok) throw new Error(`Servicio de geocodificación no disponible (${response.status})`);
    const result = await response.json();
    return Array.isArray(result) ? result.slice(0, Math.max(1, Math.min(5, Number(limit) || 1))) : [];
  } catch {
    return [];
  }
  finally { clearTimeout(timeout); }
}
async function geocodeAddress(address, city) {
  const result = await searchGeocodingSuggestions(address, city, 1);
  const latitude = Number(result?.[0]?.lat);
  const longitude = Number(result?.[0]?.lon);
  if (Number.isFinite(latitude) && Number.isFinite(longitude)) return { latitude, longitude, geocoded_at: new Date().toISOString(), geocoding_status: "Geolocalizada" };
  return { latitude: null, longitude: null, geocoded_at: null, geocoding_status: "Pendiente" };
}
function resolveShipmentStop(shipment) {
  const point = shipment.collection_point_id ? db.prepare("SELECT * FROM collection_points WHERE id=?").get(Number(shipment.collection_point_id)) : null;
  const client = shipment.client_id ? db.prepare("SELECT * FROM clients WHERE id=?").get(Number(shipment.client_id)) : null;
  const latitude = Number(shipment.latitude ?? point?.latitude ?? client?.latitude);
  const longitude = Number(shipment.longitude ?? point?.longitude ?? client?.longitude);
  return { shipment_id: Number(shipment.id), client_id: shipment.client_id || null, collection_point_id: shipment.collection_point_id || null, client_name: client?.name || "Cliente sin nombre", address: shipment.address || point?.address || client?.address || "", city: shipment.delivery_city || point?.city || client?.city || "", opening_time: shipment.delivery_window_start || point?.opening_time || client?.opening_time || "", closing_time: shipment.delivery_window_end || point?.closing_time || client?.closing_time || "", latitude: Number.isFinite(latitude) && latitude !== 0 ? latitude : null, longitude: Number.isFinite(longitude) && longitude !== 0 ? longitude : null, notes: shipment.notes || "", driver_notes: shipment.driver_notes || "", invoice_delivery_method: shipment.invoice_delivery_method || client?.invoice_delivery_method || "Pendiente de indicar", status: shipment.status || "Pendiente" };
}
function shipmentHasCompletePreparedLines(shipment) {
  const lines = db.prepare("SELECT quantity,quantity_requested,prepared_quantity,prepared FROM order_lines WHERE order_id=?").all(Number(shipment.order_id || 0));
  return lines.length > 0 && lines.every((line) => {
    const requested = Number(line.quantity_requested ?? line.quantity ?? 0);
    const prepared = Number(line.prepared_quantity) > 0 ? Number(line.prepared_quantity) : Number(line.prepared) === 1 ? Number(line.quantity || 0) : 0;
    return Math.abs(prepared - requested) < 0.001;
  });
}
const DEFAULT_ROUTE_DEPARTURE_MINUTES = 8 * 60;
const DEFAULT_TRAVEL_MINUTES_PER_KM = 2;
const roadDurationMatrixCache = new Map();
function routeClockMinutes(value) {
  const match = String(value || "").match(/(?:T|^|\s)(\d{1,2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : Number.POSITIVE_INFINITY;
}
const openingMinutes = routeClockMinutes;
function routeTimeLabel(minutes) {
  const normalized = Math.max(0, Math.round(Number(minutes) || 0));
  return `${String(Math.floor(normalized / 60) % 24).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
}
function optimizeStops(stops, originLat, originLon, durationMatrix = null, departureMinutes = DEFAULT_ROUTE_DEPARTURE_MINUTES) {
  const remaining = [...stops];
  const ordered = [];
  let currentLat = Number(originLat), currentLon = Number(originLon);
  const originLatitude = Number(originLat), originLongitude = Number(originLon);
  let elapsedMinutes = 0;
  let currentNode = 0;
  while (remaining.length) {
    let nextIndex = 0;
    if (Number.isFinite(currentLat) && Number.isFinite(currentLon)) {
      const candidates = remaining.map((stop, index) => {
        const distance = Number.isFinite(Number(stop.latitude)) && Number.isFinite(Number(stop.longitude)) ? haversineKm(currentLat, currentLon, stop.latitude, stop.longitude) : Number.POSITIVE_INFINITY;
        const matrixMinutes = durationMatrix?.[currentNode]?.[Number(stop._routeNode ?? index + 1)];
        const travelMinutes = Number.isFinite(Number(matrixMinutes)) ? Math.max(0, Math.round(Number(matrixMinutes) / 60)) : distance * DEFAULT_TRAVEL_MINUTES_PER_KM;
        const originDistance = Number.isFinite(distance) && Number.isFinite(originLatitude) && Number.isFinite(originLongitude) ? haversineKm(originLatitude, originLongitude, stop.latitude, stop.longitude) : Number.POSITIVE_INFINITY;
        const arrival = departureMinutes + elapsedMinutes + travelMinutes;
        const opening = routeClockMinutes(stop.opening_time);
        const closing = routeClockMinutes(stop.closing_time);
        const invalidWindow = closing !== Number.POSITIVE_INFINITY && opening !== Number.POSITIVE_INFINITY && closing < opening;
        const waitingMinutes = !invalidWindow && opening !== Number.POSITIVE_INFINITY ? Math.max(0, opening - arrival) : 0;
        const serviceStart = arrival + waitingMinutes;
        const lateMinutes = invalidWindow ? Number.POSITIVE_INFINITY : closing !== Number.POSITIVE_INFINITY ? Math.max(0, serviceStart - closing) : 0;
        return { index, distance, originDistance, travelMinutes, lateMinutes, waitingMinutes, opening, closing, invalidWindow, ready: waitingMinutes === 0 };
      });
      const onTime = candidates.filter((candidate) => candidate.lateMinutes === 0);
      const ready = onTime.filter((candidate) => candidate.waitingMinutes === 0);
      const pool = ready.length ? ready : onTime.length ? onTime : candidates;
      pool.sort((a, b) => (a.lateMinutes - b.lateMinutes) || Number(a.invalidWindow) - Number(b.invalidWindow) || (a.waitingMinutes - b.waitingMinutes) || (a.closing - b.closing) || (b.originDistance - a.originDistance) || (a.travelMinutes - b.travelMinutes));
      nextIndex = pool[0].index;
    }
    const selected = remaining[nextIndex];
    const selectedDistance = Number.isFinite(currentLat) && Number.isFinite(currentLon) && Number.isFinite(Number(selected?.latitude)) && Number.isFinite(Number(selected?.longitude)) ? haversineKm(currentLat, currentLon, selected.latitude, selected.longitude) : 0;
    const selectedMatrixMinutes = durationMatrix?.[currentNode]?.[Number(selected?._routeNode ?? nextIndex + 1)];
    const selectedTravelMinutes = Number.isFinite(Number(selectedMatrixMinutes)) ? Math.max(0, Math.round(Number(selectedMatrixMinutes) / 60)) : selectedDistance * DEFAULT_TRAVEL_MINUTES_PER_KM;
    const selectedArrival = departureMinutes + elapsedMinutes + selectedTravelMinutes;
    const selectedOpening = routeClockMinutes(selected?.opening_time);
    const selectedClosing = routeClockMinutes(selected?.closing_time);
    const selectedInvalidWindow = selectedClosing !== Number.POSITIVE_INFINITY && selectedOpening !== Number.POSITIVE_INFINITY && selectedClosing < selectedOpening;
    const selectedWaitingMinutes = !selectedInvalidWindow && selectedOpening !== Number.POSITIVE_INFINITY ? Math.max(0, selectedOpening - selectedArrival) : 0;
    const next = remaining.splice(nextIndex, 1)[0];
    next.distance_km = Number.isFinite(selectedDistance) ? Number(selectedDistance.toFixed(2)) : 0;
    next.travel_minutes = Math.max(0, Math.round(selectedTravelMinutes));
    next.waiting_minutes = Math.max(0, Math.round(selectedWaitingMinutes));
    next.arrival_time = routeTimeLabel(selectedArrival);
    next.service_start_time = routeTimeLabel(selectedArrival + selectedWaitingMinutes);
    next.schedule_warning = selectedInvalidWindow ? "Horario inválido" : selectedClosing !== Number.POSITIVE_INFINITY && selectedArrival + selectedWaitingMinutes > selectedClosing ? "Llegada fuera de horario" : "";
    ordered.push(next);
    elapsedMinutes += selectedTravelMinutes + selectedWaitingMinutes + DEFAULT_DELIVERY_SERVICE_MINUTES;
    currentLat = next.latitude; currentLon = next.longitude;
    currentNode = Number(next._routeNode ?? currentNode + 1);
  }
  return ordered.map((stop, index) => { const { _routeNode, ...cleanStop } = stop; return { ...cleanStop, position: index + 1 }; });
}
async function calculateRoadDurationMatrix(origin, stops) {
  const points = [origin, ...stops];
  if (points.some((point) => !Number.isFinite(Number(point?.latitude)) || !Number.isFinite(Number(point?.longitude)))) return null;
  const coordinates = points.map((point) => `${Number(point.longitude).toFixed(6)},${Number(point.latitude).toFixed(6)}`).join(";");
  const cached = roadDurationMatrixCache.get(coordinates);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`https://router.project-osrm.org/table/v1/driving/${coordinates}?annotations=duration`, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Servicio de matrices no disponible (${response.status})`);
    const body = await response.json();
    if (body?.code !== "Ok" || !Array.isArray(body?.durations)) throw new Error("No se ha encontrado una matriz de tiempos por carretera");
    roadDurationMatrixCache.set(coordinates, { value: body.durations, expiresAt: Date.now() + 300000 });
    return body.durations;
  } finally {
    clearTimeout(timeout);
  }
}
async function optimizeStopsByRoadTimes(stops, originLat, originLon) {
  const preparedStops = stops.map((stop, index) => ({ ...stop, _routeNode: index + 1 }));
  let durationMatrix = null;
  try { durationMatrix = await calculateRoadDurationMatrix({ latitude: originLat, longitude: originLon }, preparedStops); } catch {}
  return optimizeStops(preparedStops, originLat, originLon, durationMatrix);
}
function seedAlternativeOrder(stops, originLat, originLon, durationMatrix, strategy) {
  const preparedStops = stops.map((stop, index) => ({ ...stop, _routeNode: index + 1 }));
  if (strategy === "schedule") return optimizeStops(preparedStops, originLat, originLon, durationMatrix);
  const originDistance = (stop) => Number.isFinite(Number(stop.latitude)) && Number.isFinite(Number(stop.longitude)) ? haversineKm(originLat, originLon, stop.latitude, stop.longitude) : Number.POSITIVE_INFINITY;
  const opening = (stop) => routeClockMinutes(stop.opening_time);
  const closing = (stop) => routeClockMinutes(stop.closing_time);
  return preparedStops.sort((a, b) => {
    if (strategy === "closing") return (closing(a) - closing(b)) || (opening(a) - opening(b)) || (originDistance(b) - originDistance(a));
    if (strategy === "nearest") return (originDistance(a) - originDistance(b)) || (opening(a) - opening(b));
    return (originDistance(b) - originDistance(a)) || (opening(a) - opening(b));
  }).map((stop, index) => ({ ...stop, position: index + 1 }));
}
async function createRouteAlternatives(stops, originLat, originLon) {
  const preparedStops = stops.map((stop, index) => ({ ...stop, _routeNode: index + 1 }));
  let durationMatrix = null;
  try { durationMatrix = await calculateRoadDurationMatrix({ latitude: originLat, longitude: originLon }, preparedStops); } catch {}
  const byId = new Map(preparedStops.map((stop) => [Number(stop.shipment_id), stop]));
  const variants = [
    { title: "Horario primero", description: "Prioriza las ventanas de recepción y reparte la carga de forma equilibrada.", strategy: "schedule", split: "balanced" },
    { title: "Ruta continua", description: "Mantiene una secuencia geográfica y divide los pedidos en dos bloques.", strategy: "schedule", split: "contiguous" },
    { title: "Cierres más urgentes", description: "Atiende primero los clientes cuyo horario termina antes y los divide en dos bloques.", strategy: "closing", split: "contiguous" },
    { title: "Distancia alternativa", description: "Prueba una distribución distinta dando prioridad a los puntos más cercanos para reducir saltos.", strategy: "nearest", split: "alternate-middle", reverse: true },
  ];
  const alternatives = [];
  for (const variant of variants) {
    const seed = seedAlternativeOrder(preparedStops.map((stop) => ({ ...stop })), originLat, originLon, durationMatrix, variant.strategy);
    if (variant.reverse) seed.reverse();
    const buckets = [[], []];
    if (variant.split === "contiguous") {
      const splitAt = Math.ceil(seed.length / 2);
      buckets[0] = seed.slice(0, splitAt).map((stop) => Number(stop.shipment_id));
      buckets[1] = seed.slice(splitAt).map((stop) => Number(stop.shipment_id));
    } else if (variant.split === "alternate" || variant.split === "alternate-middle") {
      seed.forEach((stop, index) => buckets[variant.split === "alternate-middle" ? (index + 1) % 2 : index % 2].push(Number(stop.shipment_id)));
    } else {
      const totals = [0, 0];
      seed.forEach((stop) => {
        const target = totals[0] <= totals[1] ? 0 : 1;
        buckets[target].push(Number(stop.shipment_id));
        const distance = Number.isFinite(Number(stop.latitude)) && Number.isFinite(Number(stop.longitude)) ? haversineKm(originLat, originLon, stop.latitude, stop.longitude) : 0;
        totals[target] += distance * DEFAULT_TRAVEL_MINUTES_PER_KM + DEFAULT_DELIVERY_SERVICE_MINUTES;
      });
    }
    const columns = [];
    for (const shipmentIds of buckets) {
      const bucketStops = shipmentIds.map((id) => byId.get(id)).filter(Boolean).map((stop) => ({ ...stop }));
      const ordered = bucketStops.length > 1 ? optimizeStops(bucketStops, originLat, originLon, durationMatrix) : bucketStops.map((stop, index) => { const { _routeNode, ...cleanStop } = stop; return { ...cleanStop, position: index + 1 }; });
      const estimate = ordered.length ? await calculateRoadRouteEstimate({ latitude: originLat, longitude: originLon }, ordered) : { distance_km: 0, driving_minutes: 0, waiting_minutes: 0, service_minutes: 0, total_minutes: 0, time_window_warnings: [] };
      columns.push({ shipment_ids: ordered.map((stop) => Number(stop.shipment_id)).filter(Boolean), stops: ordered, estimate });
    }
    const totalMinutes = Math.max(...columns.map((column) => Number(column.estimate.total_minutes || 0)), 0);
    const combinedMinutes = columns.reduce((total, column) => total + Number(column.estimate.total_minutes || 0), 0);
    const totalDistance = columns.reduce((total, column) => total + Number(column.estimate.distance_km || 0), 0);
    const warnings = columns.flatMap((column) => column.estimate.time_window_warnings || []);
    alternatives.push({ ...variant, total_minutes: totalMinutes, combined_minutes: combinedMinutes, total_distance_km: Number(totalDistance.toFixed(1)), late_stops: warnings.length, columns });
  }
  // Presentamos primero la alternativa más operativa. Las ventanas de
  // recepción son obligatorias; después priorizamos el tiempo real del
  // camión, los kilómetros y, por último, el tiempo combinado de ambos.
  alternatives.sort((a, b) => (
    Number(a.late_stops || 0) - Number(b.late_stops || 0)
    || Number(a.total_minutes || 0) - Number(b.total_minutes || 0)
    || Number(a.total_distance_km || 0) - Number(b.total_distance_km || 0)
    || Number(a.combined_minutes || 0) - Number(b.combined_minutes || 0)
  ));
  return alternatives.map((alternative, index) => ({
    ...alternative,
    rank: index + 1,
    recommended: index === 0,
  }));
}
const roadRouteEstimateCache = new Map();
const DEFAULT_DELIVERY_SERVICE_MINUTES = 15;
function calculateSequentialRouteSchedule(stops, legMinutes, departureMinutes = DEFAULT_ROUTE_DEPARTURE_MINUTES) {
  let elapsedMinutes = 0;
  let drivingMinutes = 0;
  let waitingMinutes = 0;
  const schedule = [];
  const warnings = [];
  stops.forEach((stop, index) => {
    const travelMinutes = Math.max(0, Math.round(Number(legMinutes[index] || 0)));
    drivingMinutes += travelMinutes;
    elapsedMinutes += travelMinutes;
    const arrivalMinutes = departureMinutes + elapsedMinutes;
    const opening = routeClockMinutes(stop.opening_time);
    const closing = routeClockMinutes(stop.closing_time);
    const invalidWindow = closing !== Number.POSITIVE_INFINITY && opening !== Number.POSITIVE_INFINITY && closing < opening;
    const wait = !invalidWindow && opening !== Number.POSITIVE_INFINITY ? Math.max(0, opening - arrivalMinutes) : 0;
    const serviceStart = arrivalMinutes + wait;
    const late = invalidWindow || (closing !== Number.POSITIVE_INFINITY && serviceStart > closing);
    waitingMinutes += wait;
    elapsedMinutes += wait + DEFAULT_DELIVERY_SERVICE_MINUTES;
    const entry = { shipment_id: stop.shipment_id || null, position: index + 1, arrival_time: routeTimeLabel(arrivalMinutes), service_start_time: routeTimeLabel(serviceStart), travel_minutes: travelMinutes, waiting_minutes: Math.round(wait), service_minutes: DEFAULT_DELIVERY_SERVICE_MINUTES, opening_time: stop.opening_time || "", closing_time: stop.closing_time || "", within_window: !late };
    schedule.push(entry);
    if (late) warnings.push({ ...entry, client_name: stop.client_name || "Cliente sin nombre", message: invalidWindow ? "Horario inválido: el cierre es anterior a la apertura." : `Llegada estimada fuera de horario (${entry.service_start_time}).` });
  });
  return { driving_minutes: drivingMinutes, waiting_minutes: Math.round(waitingMinutes), service_minutes: stops.length * DEFAULT_DELIVERY_SERVICE_MINUTES, total_minutes: Math.max(0, Math.round(elapsedMinutes)), schedule, time_window_warnings: warnings };
}
async function calculateRoadRouteEstimate(origin, stops) {
  const validStops = stops.filter((point) => Number.isFinite(Number(point?.latitude)) && Number.isFinite(Number(point?.longitude)));
  const points = [origin, ...validStops].filter((point) => Number.isFinite(Number(point?.latitude)) && Number.isFinite(Number(point?.longitude)));
  if (points.length < 2) {
    const schedule = calculateSequentialRouteSchedule(stops, stops.map(() => 0));
    return { provider: "OSRM", distance_km: 0, leg_distances_km: validStops.map(() => 0), driving_minutes: schedule.driving_minutes, waiting_minutes: schedule.waiting_minutes, service_minutes: stops.length * DEFAULT_DELIVERY_SERVICE_MINUTES, total_minutes: schedule.total_minutes, located_stops: Math.max(0, points.length - 1), schedule: schedule.schedule, time_window_warnings: schedule.time_window_warnings };
  }
  const coordinates = points.map((point) => `${Number(point.longitude).toFixed(6)},${Number(point.latitude).toFixed(6)}`).join(";");
  const cacheKey = `${coordinates}|${validStops.map((stop) => `${stop.opening_time || ""}-${stop.closing_time || ""}`).join(";")}`;
  const cached = roadRouteEstimateCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`https://router.project-osrm.org/route/v1/driving/${coordinates}?overview=false&steps=false`, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Servicio de rutas no disponible (${response.status})`);
    const body = await response.json();
    const route = body?.routes?.[0];
    if (!route || body.code !== "Ok") throw new Error("No se ha encontrado una ruta por carretera");
    const routeDrivingMinutes = Math.max(0, Math.round(Number(route.duration || 0) / 60));
    const legMinutes = validStops.map((_stop, index) => Math.max(0, Math.round(Number(route.legs?.[index]?.duration || 0) / 60)));
    const schedule = calculateSequentialRouteSchedule(validStops, legMinutes);
    const drivingMinutes = schedule.driving_minutes || routeDrivingMinutes;
    const value = {
      provider: "OSRM",
      distance_km: Number((Number(route.distance || 0) / 1000).toFixed(1)),
      leg_distances_km: validStops.map((_stop, index) => Number((Number(route.legs?.[index]?.distance || 0) / 1000).toFixed(2))),
      driving_minutes: drivingMinutes,
      waiting_minutes: schedule.waiting_minutes,
      service_minutes: stops.length * DEFAULT_DELIVERY_SERVICE_MINUTES,
      total_minutes: drivingMinutes + schedule.waiting_minutes + stops.length * DEFAULT_DELIVERY_SERVICE_MINUTES,
      located_stops: points.length - 1,
      schedule: schedule.schedule,
      time_window_warnings: schedule.time_window_warnings,
    };
    roadRouteEstimateCache.set(cacheKey, { value, expiresAt: Date.now() + 300000 });
    return value;
  } finally {
    clearTimeout(timeout);
  }
}
if (!remoteMode) try {
  const automaticBackup = db.prepare("SELECT id FROM scheduled_tasks WHERE status='Activa' AND LOWER(title)=LOWER(?) LIMIT 1").get("Copia automática de Turso");
  if (!automaticBackup) {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO scheduled_tasks(title,action_text,schedule_type,recurrence,next_run,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run("Copia automática de Turso", "backup: crear copia de seguridad", "Recurrente", "diaria", new Date(Date.now() + 86400000).toISOString(), "Activa", "Sistema", now, now);
  }
} catch {}
// Auditoría común para todos los módulos: permite ordenar, filtrar y ejecutar
// acciones temporales desde el asistente sin depender de nombres o suposiciones.
if (!remoteMode) {
  for (const table of tables) {
    for (const column of ["created_at", "updated_at", "deleted", "deleted_at", "deleted_by"]) {
      try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`); } catch {}
    }
    const migrationNow = new Date().toISOString();
    db.prepare(`UPDATE ${table} SET created_at=COALESCE(created_at,?), updated_at=COALESCE(updated_at,created_at,?), deleted=COALESCE(deleted,0)`).run(migrationNow, migrationNow);
  }
}
// Índices de las búsquedas y listados más utilizados. Se crean de forma
// tolerante para que las instalaciones antiguas puedan migrar sin romperse.
const indexStatements = [];
for (const [name, table, columns] of [
  ["idx_clients_name", "clients", "name"],
  ["idx_clients_updated", "clients", "updated_at"],
  ["idx_products_name", "products", "name"],
  ["idx_products_stock", "products", "stock"],
  ["idx_products_updated", "products", "updated_at"],
  ["idx_orders_status_created", "orders", "status, created_at"],
  ["idx_orders_client", "orders", "client_id"],
  ["idx_orders_delivery_date", "orders", "delivery_date"],
  ["idx_orders_preparation_date", "orders", "preparation_date"],
  ["idx_orders_shipping_date", "orders", "shipping_date"],
  ["idx_order_lines_order", "order_lines", "order_id"],
  ["idx_order_lines_product", "order_lines", "product_id"],
  ["idx_order_line_lots_line", "order_line_lots", "order_line_id"],
  ["idx_quotes_status_created", "quotes", "status, created_at"],
  ["idx_quotes_client", "quotes", "client_id"],
  ["idx_invoices_status_date", "invoices", "status, created_at"],
  ["idx_invoices_client", "invoices", "client_id"],
  ["idx_invoice_lines_invoice", "invoice_lines", "invoice_id"],
  ["idx_delivery_notes_order", "delivery_notes", "order_id"],
  ["idx_delivery_note_lines_note", "delivery_note_lines", "delivery_note_id"],
  ["idx_collection_points_client", "collection_points", "client_id, id"],
  ["idx_shipments_status_date", "shipments", "status, expected_delivery_at"],
  ["idx_shipments_expected_date", "shipments", "expected_delivery_at"],
  ["idx_shipments_preparation_date", "shipments", "preparation_date"],
  ["idx_shipments_order", "shipments", "order_id"],
  ["idx_inventory_product_date", "inventory_movements", "product_id, movement_date"],
  ["idx_payments_invoice_date", "payments", "invoice_id, payment_date"],
  ["idx_delivery_route_positions_route", "delivery_route_positions", "route_id, id"],
  ["idx_vehicle_trips_route", "vehicle_trips", "route_id, id"],
  ["idx_goods_receipts_supplier_date", "goods_receipts", "supplier_id, receipt_date"],
  ["idx_goods_receipt_lines_receipt", "goods_receipt_lines", "receipt_id, product_id"],
  ["idx_goods_receipt_incidents_receipt", "goods_receipt_incidents", "receipt_id, status"],
  ["idx_expenses_date_client", "expenses", "expense_date, client_id"],
  ["idx_notes_pending", "notes", "important, completed, created_at"],
  ["idx_audit_actor_date", "audit_logs", "actor, created_at"],
  ["idx_audit_resource_date", "audit_logs", "resource, created_at"],
  ["idx_tasks_status_next_run", "scheduled_tasks", "status, next_run"],
  ["idx_templates_type_status", "document_templates", "type, status"],
  ["idx_users_role", "users", "role"],
  ["idx_whatsapp_client_date", "whatsapp_messages", "client_id, created_at"],
  ["idx_whatsapp_review", "whatsapp_messages", "human_review, status"],
  ["idx_price_history_product_date", "product_price_history", "product_id, created_at"],
  ["idx_product_location_history_product_date", "product_location_history", "product_id, changed_at"],
  ["idx_product_suppliers_product", "product_suppliers", "product_id, active"],
  ["idx_suppliers_external_code", "suppliers", "source_system, external_code"],
  ["idx_clients_external_code", "clients", "source_system, external_code"],
  ["idx_products_external_code", "products", "source_system, external_code"],
  ["idx_import_records_batch", "import_records", "batch_id, entity, source_code"],
  ["idx_product_lots_expiry", "product_lots", "product_id, expiry_date"],
  ["idx_purchase_suggestions_status", "purchase_suggestions", "status, created_at"],
  ["idx_vehicles_active", "vehicles", "active, name"],
  ["idx_driver_daily_closures_date_route", "driver_daily_closures", "closure_date, route_id"],
  ["idx_vehicle_trips_vehicle_date", "vehicle_trips", "vehicle_id, route_date"],
  ["idx_vehicle_refuels_vehicle_date", "vehicle_refuels", "vehicle_id, fuel_date"],
  ["idx_vehicle_maintenance_vehicle_date", "vehicle_maintenance", "vehicle_id, maintenance_date"],
]) {
  indexStatements.push(`CREATE INDEX IF NOT EXISTS ${name} ON ${table}(${columns})`);
}
try { db.exec(indexStatements.join(";")); } catch {}
try { db.exec("PRAGMA optimize;"); } catch {}
if (!remoteMode) db.prepare("UPDATE document_templates SET format=COALESCE(format,'HTML')").run();
if (!remoteMode && Number(db.prepare("SELECT COUNT(*) n FROM document_templates WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0").get().n) === 0) {
  const templates = [
    ["TPL-PRE-001", "Presupuesto comercial", "Presupuesto", "Plantilla para enviar una propuesta comercial al cliente.", "Presupuesto {{codigo}} · {{cliente}}", "Hola {{contacto}},\n\nTe enviamos el presupuesto {{codigo}} para el suministro de bebidas solicitado.\n\nBase imponible: {{base}}\nIVA: {{iva}}\nTotal: {{total}}\nValidez: {{validez}}\n\nQuedamos a tu disposición.\n\nUn saludo,\nExclusivas Inteligentes"],
    ["TPL-COR-001", "Correo de confirmación de pedido", "Correo", "Confirmación de pedido y fecha de entrega.", "Pedido {{pedido}} confirmado · {{cliente}}", "Hola {{contacto}},\n\nHemos registrado el pedido {{pedido}} por un importe de {{total}}.\nLa entrega está prevista para el {{fecha_entrega}} en {{direccion}}.\n\nGracias por confiar en Exclusivas Inteligentes."],
    ["TPL-ALB-001", "Albarán de entrega", "Albarán", "Documento de entrega asociado a un pedido.", "Albarán {{codigo}} · {{cliente}}", "ALBARÁN {{codigo}}\nCliente: {{cliente}}\nDirección: {{direccion}}\nPedido relacionado: {{pedido}}\nFecha de entrega: {{fecha_entrega}}\n\nDetalle de productos:\n{{lineas}}\n\nRecibido por: ____________________\nFirma: __________________________"],
    ["TPL-FAC-001", "Factura estándar", "Factura", "Plantilla fiscal para facturas de clientes.", "Factura {{codigo}} · {{cliente}}", "FACTURA {{codigo}}\nFecha: {{fecha}}\nCliente: {{cliente}}\nNIF/CIF: {{nif}}\nDirección: {{direccion}}\n\nConceptos:\n{{lineas}}\n\nBase imponible: {{base}}\nIVA: {{iva}}\nTOTAL: {{total}}\nForma de pago: {{forma_pago}}"],
    ["TPL-CAR-001", "Hoja de carga para almacén", "Hoja de carga", "Instrucciones internas para preparar y cargar el reparto.", "Hoja de carga {{codigo}} · {{fecha}}", "HOJA DE CARGA {{codigo}}\nFecha y hora de salida: {{salida}}\nResponsable de preparación: {{preparador}}\nTransportista: {{transportista}}\n\nCliente: {{cliente}}\nDirección de entrega: {{direccion}}\nFranja prevista: {{franja}}\n\nProductos a cargar:\n{{lineas}}\n\nIndicaciones: {{notas}}"],
    ["TPL-CON-001", "Contrato de colaboración con cliente", "Contrato", "Documento base para formalizar la relación comercial.", "Condiciones de colaboración · {{cliente}}", "CONTRATO DE COLABORACIÓN COMERCIAL\n\nREUNIDOS\nDe una parte, Exclusivas Inteligentes.\nDe otra parte, {{cliente}}, con NIF/CIF {{nif}}.\n\nCONDICIONES\n1. Objeto y alcance del suministro.\n2. Precios, descuentos y condiciones de pago.\n3. Plazos y condiciones de entrega.\n4. Duración y revisión del acuerdo.\n\nFirmado en {{ciudad}}, a {{fecha}}.\n\nExclusivas Inteligentes                 {{cliente}}"],
    ["TPL-INI-001", "Ficha de primera colaboración", "Alta de cliente", "Ficha inicial para recoger datos y condiciones del cliente.", "Primera colaboración · {{cliente}}", "FICHA DE PRIMERA COLABORACIÓN\n\nEmpresa: {{cliente}}\nNIF/CIF: {{nif}}\nContacto: {{contacto}}\nTeléfono: {{telefono}}\nCorreo: {{email}}\nDirección de entrega: {{direccion}}\n\nCondiciones acordadas:\n{{condiciones}}\n\nResponsable comercial: {{responsable}}\nFecha de alta: {{fecha}}"],
    ["TPL-CND-001", "Condiciones generales de suministro", "Condiciones", "Texto de condiciones comerciales y logísticas.", "Condiciones generales · Exclusivas Inteligentes", "CONDICIONES GENERALES DE SUMINISTRO\n\nLos pedidos quedan sujetos a disponibilidad y confirmación.\nLos precios incluyen las condiciones indicadas en cada presupuesto.\nLas entregas se realizarán en la dirección y franja acordadas.\nLas incidencias deberán comunicarse en un plazo razonable desde la entrega.\n\nEstas condiciones pueden complementarse con acuerdos particulares del cliente."],
  ];
  const insert = db.prepare("INSERT INTO document_templates(code,title,type,format,description,subject,content,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  const now = new Date().toISOString();
  for (const template of templates) insert.run(template[0], template[1], template[2], template[2] === "Correo" ? "Correo electrónico" : "HTML", template[3], template[4], template[5], "Activa", "Sistema", now, now);
}
// Datos de apoyo para que el motor pueda comparar alternativas desde el primer
// arranque. Se crean una sola vez y después quedan totalmente editables.
if (!remoteMode) try {
  const products = db.prepare("SELECT id,cost_price,primary_supplier_id,supplier_id FROM products WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id").all();
  const suppliers = db.prepare("SELECT id,minimum_order,transport_cost,lead_time_days,reliability_percent,rappel_percent FROM suppliers WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id").all();
  if (products.length && suppliers.length && Number(db.prepare("SELECT COUNT(*) n FROM product_suppliers").get().n) === 0) {
    const offer = db.prepare("INSERT INTO product_suppliers(product_id,supplier_id,supplier_ref,unit_cost,minimum_order,order_unit,transport_cost,lead_time_days,promotion,rappel_percent,reliability_percent,is_primary,is_fixed,active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const now = new Date().toISOString();
    products.forEach((product, index) => {
      const primary = suppliers.find((s) => Number(s.id) === Number(product.primary_supplier_id || product.supplier_id)) || suppliers[index % suppliers.length];
      const alternative = suppliers.find((s) => Number(s.id) !== Number(primary.id)) || primary;
      const base = Number(product.cost_price || 1);
      offer.run(product.id, primary.id, `REF-${String(product.id).padStart(4, "0")}`, base, primary.minimum_order || 1, "caja", primary.transport_cost || 0, primary.lead_time_days || 2, "Rappel anual según volumen", primary.rappel_percent || 0, primary.reliability_percent || 95, 1, 1, 1, now, now);
      offer.run(product.id, alternative.id, `ALT-${String(product.id).padStart(4, "0")}`, base * 1.04, alternative.minimum_order || 1, "caja", alternative.transport_cost || 0, alternative.lead_time_days || 3, "Promoción puntual", alternative.rappel_percent || 0, alternative.reliability_percent || 90, 0, 0, 1, now, now);
    });
  }
  const lotCount = Number(db.prepare("SELECT COUNT(*) n FROM product_lots").get().n);
  if (products.length && lotCount === 0) {
    const insertLot = db.prepare("INSERT INTO product_lots(product_id,lot_code,quantity,expiry_date,received_date,created_at,updated_at) VALUES(?,?,?,?,?,?,?)");
    const now = new Date().toISOString();
    products.slice(0, Math.min(products.length, 30)).forEach((product, index) => insertLot.run(product.id, `LOTE-${new Date().getFullYear()}-${String(index + 1).padStart(3, "0")}`, Math.max(0, Number(db.prepare("SELECT stock FROM products WHERE id=?").get(product.id)?.stock || 0)), new Date(Date.now() + (60 + index * 7) * 86400000).toISOString().slice(0, 10), new Date(Date.now() - 20 * 86400000).toISOString().slice(0, 10), now, now));
  }
  if (products.length > 1 && Number(db.prepare("SELECT COUNT(*) n FROM product_equivalents").get().n) === 0) {
    const equivalent = db.prepare("INSERT INTO product_equivalents(product_id,equivalent_product_id,priority,notes,active,created_at) VALUES(?,?,?,?,?,?)");
    const now = new Date().toISOString();
    products.slice(0, -1).forEach((product, index) => equivalent.run(product.id, products[index + 1].id, 1, "Sustituto recomendado si no hay disponibilidad del producto principal.", 1, now));
  }
} catch {}
const send = (r, s, d) => {
  r.writeHead(s, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  r.end(JSON.stringify(d));
};
const sendPdf = (r, buffer, filename, disposition = "inline") => {
  r.writeHead(200, {
    "Content-Type": "application/pdf",
    "Content-Length": String(buffer.length),
    "Content-Disposition": `${disposition}; filename="${String(filename || "factura.pdf").replace(/["\\\\\\r\\\\n]/g, "_")}"`,
    "Cache-Control": "private, no-store",
    "Access-Control-Allow-Origin": "*",
  });
  r.end(buffer);
};
async function sendInvoiceEmail(invoice, pdf, shareUrl, recipient) {
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  const from = String(process.env.RESEND_FROM_EMAIL || "").trim();
  const to = String(recipient || "").trim();
  const subject = `Factura ${invoice.code || `#${invoice.id}`} · Exclusivas Inteligentes`;
  const body = `Hola,\n\nTe enviamos la factura ${invoice.code || `#${invoice.id}`} de Exclusivas Inteligentes.\n\nPuedes consultar o descargarla desde este enlace seguro:\n${shareUrl}\n\nUn saludo.`;
  if (!apiKey || !from) return { mode: "mailto", to, subject, body, share_url: shareUrl };
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      html: `<p>Hola,</p><p>Te enviamos la factura <strong>${pdfSafeText(invoice.code || `#${invoice.id}`)}</strong> de Exclusivas Inteligentes.</p><p><a href="${shareUrl}">Consultar o descargar factura</a></p><p>Un saludo.</p>`,
      attachments: [{ filename: `${invoice.code || `factura-${invoice.id}`}.pdf`, content: pdf.toString("base64") }],
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result?.message || result?.error || "El proveedor de correo rechazó el envío");
  return { mode: "resend", provider_id: result.id || null, to, subject, share_url: shareUrl };
}
async function sendPortalOrderEmail(order, shareUrl, recipient) {
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  const from = String(process.env.RESEND_FROM_EMAIL || "").trim();
  const to = String(recipient || "").trim();
  if (!apiKey || !from || !to || !to.includes("@")) return { mode: "disabled", to: to || null, share_url: shareUrl };
  const subject = `Pedido ${order.code || `#${order.id}`} recibido · Exclusivas Inteligentes`;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      html: `<p>Hemos recibido tu pedido <strong>${pdfSafeText(order.code || `#${order.id}`)}</strong>.</p><p>Queda pendiente de revisión y preparación por nuestro equipo.</p>${shareUrl ? `<p><a href="${shareUrl}">Consultar el pedido</a></p>` : ""}<p>Un saludo.</p>`,
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result?.message || result?.error || "El proveedor de correo rechazó el aviso del pedido");
  return { mode: "resend", provider_id: result.id || null, to, share_url: shareUrl };
}
const READ_CACHE_MS = 60000;
const REMOTE_READ_CACHE_MS = 5000;
const listColumnsCache = new Map();
function hasColumn(resource, column) {
  const key = `${resource}:${column}`;
  if (!schemaColumnsCache.has(key)) {
    const columns = db.prepare(`PRAGMA table_info(${resource})`).all().map((item) => String(item.name || ""));
    schemaColumnsCache.set(key, columns.includes(column));
  }
  return schemaColumnsCache.get(key);
}
function normalizeReturnDisposition(input = {}) {
  const destination = String(input.stock_destination || "Stock disponible").trim();
  const condition = String(input.return_condition || "Apta para stock").trim();
  const allowedDestinations = ["Stock disponible", "Cuarentena", "Merma", "Devolución a proveedor"];
  if (!allowedDestinations.includes(destination)) return { error: "El destino de la devolución no es válido" };
  if (destination !== "Stock disponible" && !String(input.quarantine_reason || input.reason || "").trim()) {
    return { error: "Indica el motivo para enviar la devolución a cuarentena, merma o proveedor" };
  }
  const productId = Number(input.product_id || 0);
  const lotId = Number(input.lot_id || 0) || null;
  let lot = null;
  if (lotId) {
    lot = db.prepare("SELECT * FROM product_lots WHERE id=? AND product_id=?").get(lotId, productId);
    if (!lot) return { error: "El lote seleccionado no existe para ese producto" };
  }
  return {
    values: {
      return_condition: condition,
      stock_destination: destination,
      quarantine_reason: String(input.quarantine_reason || input.reason || "").trim() || null,
      lot_id: lotId,
      lot_code_snapshot: String(input.lot_code_snapshot || lot?.lot_code || "").trim() || null,
      expiry_date_snapshot: String(input.expiry_date_snapshot || lot?.expiry_date || "").trim() || null,
    },
  };
}
const lookupFields = {
  clients: ["id", "name", "city", "address", "billing_address", "billing_city", "opening_time", "closing_time", "weekly_closed_day", "invoice_delivery_method", "equivalence_surcharge_enabled", "latitude", "longitude", "geocoding_status", "contact", "contacts_json", "phone", "email", "active", "external_code", "payment_terms", "notes", "special_conditions", "credit_limit"],
  suppliers: ["id", "name", "tax_id", "contact", "contacts_json", "phone", "email", "address", "city", "latitude", "longitude", "geocoding_status", "active", "minimum_order", "transport_cost", "lead_time_days", "reliability_percent", "rappel_percent", "external_code", "source_system", "source_warehouse_code", "source_balance", "source_overdue_balance", "source_payments", "source_dataverse_matched"],
  warehouses: ["id", "name", "address"],
  collection_points: ["id", "code", "name", "client_id", "address", "city", "contact", "phone", "email", "opening_hours", "opening_time", "closing_time", "geocoding_status", "latitude", "longitude"],
  // Listado compacto: la tabla no necesita descargar todos los metadatos ni
  // columnas internas del producto. La ficha completa se solicita por ID al
  // editarlo, evitando una respuesta pesada al entrar en Productos.
  products: ["id", "name", "sku", "description", "barcode", "supplier_ref", "category", "category_code", "brand", "format", "unit", "units_per_case", "unit_price", "box_price", "pack4_price", "pack6_price", "pallet_price", "cost_price", "markup_percent", "margin_percent", "vat", "stock", "stock_reserved", "min_stock", "stock_min", "stock_target", "stock_safety", "family", "subfamily", "purchase_format", "sale_format", "cases_per_pallet", "units_per_pallet", "weight_kg", "volume_m3", "warehouse_location", "warehouse_id", "picking_order", "product_status", "active", "created_at", "preorder", "product_tracking_code", "inventory_valuation_method", "primary_supplier_id", "fixed_supplier", "target_margin_percent", "min_margin_percent", "freight_cost", "handling_cost", "real_cost", "last_direct_cost", "tax_surcharge_percent", "extra_tax_name", "extra_tax_percent", "lot_tracking", "expiry_tracking", "returnable_packaging", "supplier_id", "photo_url", "photo_thumbnail_url", "photo_web_url"],
  orders: ["id", "code", "client_id", "status", "amount", "created_at", "order_date", "updated_at", "delivery_date", "preparation_date", "shipping_date", "address", "delivery_city", "collection_point_id", "urgent", "stock_alert", "notes", "loading_notes", "driver_notes"],
  shipments: ["id", "code", "order_id", "client_id", "collection_point_id", "status", "expected_delivery_at", "preparation_date", "address", "delivery_city", "delivery_window_start", "delivery_window_end", "carrier", "packages", "incidents", "notes", "driver_notes", "invoice_delivery_method", "prepared_at", "prepared_by", "preparation_closed_at", "preparation_closed_by", "shipped_at", "shipped_by", "departure_at", "delivered_at", "delivered_by", "delivery_signature_status", "delivery_recipient_name", "delivery_signature_at", "delivery_signature_by", "delivery_signature_note", "payment_received_status", "payment_received_amount", "payment_received_method", "payment_received_reference", "payment_received_note", "payment_received_at", "payment_received_by", "public_tracking_token"],
  order_lines: ["id", "order_id", "product_id", "quantity", "quantity_requested", "quantity_unit", "prepared", "prepared_quantity", "preparation_status", "incident_resolution"],
  invoices: ["id", "code", "order_id", "client_id", "amount", "vat", "base_amount", "vat_amount", "equivalence_surcharge_enabled", "equivalence_surcharge_amount", "equivalence_surcharge_breakdown", "gtr_enabled", "status", "created_at", "issue_date", "due_date", "client_name_snapshot", "client_legal_name_snapshot", "client_tax_id_snapshot", "client_billing_address_snapshot", "client_billing_city_snapshot", "client_delivery_address_snapshot", "client_delivery_city_snapshot"],
  purchase_orders: ["id", "code", "title", "supplier_id", "status", "order_date", "expected_date", "amount", "validation_status", "supplier_invoice_code", "invoice_date", "payment_terms_snapshot", "payment_due_date", "payment_status", "payment_paid_at", "payment_reference", "delivery_warehouse_id", "delivery_address", "delivery_city"],
  goods_receipts: ["id", "code", "counterparty_type", "client_id", "supplier_id", "purchase_order_id", "purchase_invoice_id", "warehouse_id", "receipt_date", "status", "validation_status", "validated_by", "validated_at", "stock_applied", "stock_on_validation", "stock_added_quantity", "stock_applied_at", "stock_applied_by", "line_count", "incident_count", "received_by", "notes"],
  goods_receipt_lines: ["id", "receipt_id", "product_id", "product_name_snapshot", "expected_quantity", "received_quantity", "quantity_unit", "damaged_quantity", "substituted_quantity", "substitute_product_id", "unit_cost", "expected_value", "received_value", "economic_difference", "status", "lot_id", "lot_code", "expiry_date", "notes", "location_verified_status", "location_verified_code", "location_verified_reason", "location_verified_by", "location_verified_at"],
  goods_receipt_incidents: ["id", "receipt_id", "receipt_line_id", "supplier_id", "type", "description", "expected_quantity", "received_quantity", "damaged_quantity", "substituted_quantity", "substitute_product_id", "economic_difference", "status", "claim_status", "attachment_name", "attachment_mime", "created_by", "created_at"],
  payments: ["id", "invoice_id", "amount", "payment_date", "method", "reference", "notes", "status", "voided_at", "voided_by", "void_reason"],
  inventory_movements: ["id", "product_id", "warehouse_id", "movement_type", "quantity", "stock_effect", "reference", "movement_date", "notes"],
  product_lots: ["id", "product_id", "lot_code", "quantity", "quarantine_quantity", "waste_quantity", "expiry_date", "received_date", "warehouse_id", "barcode"],
  expenses: ["id", "code", "client_id", "expense_date", "category", "vendor", "amount", "vat", "payment_method", "notes", "attachment_name", "status", "created_by", "route_id", "route_code", "vehicle_id", "driver", "created_at"],
};
const lookupProfiles = {
  products: {
    order: ["id", "name", "sku", "barcode", "brand", "format", "unit", "units_per_case", "units_per_pallet", "unit_price", "cost_price", "real_cost", "min_margin_percent", "target_margin_percent", "stock", "stock_reserved", "active", "product_status"],
    lines: ["id", "name", "sku", "barcode"],
  },
};
function listSelectFor(resource) {
  if (resource === "delivery_notes") {
    const linkedInvoice = `SELECT invoices.id FROM invoices WHERE CAST(COALESCE(invoices.deleted,0) AS INTEGER)=0 AND COALESCE(invoices.status,'')<>'Anulada' AND (invoices.delivery_note_id=delivery_notes.id OR EXISTS(SELECT 1 FROM invoice_delivery_notes WHERE invoice_delivery_notes.invoice_id=invoices.id AND invoice_delivery_notes.delivery_note_id=delivery_notes.id) OR invoices.order_id=delivery_notes.order_id OR EXISTS(SELECT 1 FROM invoice_orders WHERE invoice_orders.invoice_id=invoices.id AND invoice_orders.order_id=delivery_notes.order_id)) ORDER BY invoices.id DESC LIMIT 1`;
    return `delivery_notes.*,(SELECT id FROM shipments WHERE shipments.order_id=delivery_notes.order_id AND CAST(COALESCE(shipments.deleted,0) AS INTEGER)=0 ORDER BY shipments.id DESC LIMIT 1) AS shipment_id,(SELECT code FROM invoices WHERE id=(${linkedInvoice})) AS invoice_code,(SELECT status FROM invoices WHERE id=(${linkedInvoice})) AS invoice_status,(SELECT GROUP_CONCAT(DISTINCT NULLIF(TRIM(payments.method),'')) FROM payments WHERE payments.invoice_id=(${linkedInvoice}) AND CAST(COALESCE(payments.deleted,0) AS INTEGER)=0 AND COALESCE(payments.status,'Aplicado')<>'Anulado' AND payments.voided_at IS NULL) AS invoice_payment_method`;
  }
  if (resource === "quotes") {
    return `quotes.*,(SELECT TRIM(COALESCE(clients.name,'') || CASE WHEN TRIM(COALESCE(clients.city,''))<>'' THEN ' · ' || TRIM(clients.city) ELSE '' END) FROM clients WHERE clients.id=quotes.client_id) AS client_name_snapshot`;
  }
  if (!["products", "expenses"].includes(resource)) return "*";
  if (!listColumnsCache.has(resource)) {
    const excluded = resource === "products"
      ? new Set(["photo_data"])
      : resource === "expenses"
        ? new Set(["attachment_data"])
        : resource === "goods_receipt_incidents"
          ? new Set(["attachment_data", "attachments_json"])
          : new Set();
    const columns = db.prepare(`PRAGMA table_info(${resource})`).all()
      .map((column) => String(column.name || ""))
      .filter((column) => column && !excluded.has(column))
      .map((column) => `\"${column.replaceAll('"', '""')}\"`);
    listColumnsCache.set(resource, columns.length ? columns.join(",") : "*");
  }
  return listColumnsCache.get(resource);
}
function lookupSelectFor(resource, profile = "") {
  const requested = lookupProfiles[resource]?.[profile] || lookupFields[resource];
  if (!requested) return listSelectFor(resource);
  const cacheKey = `lookup:${resource}:${profile || "default"}`;
  if (!listColumnsCache.has(cacheKey)) {
    const available = new Set(db.prepare(`PRAGMA table_info(${resource})`).all().map((column) => String(column.name || "")));
    const tablePrefix = ["orders", "shipments", "invoices", "payments"].includes(resource) ? `${resource}.` : "";
    const columns = requested.filter((column) => available.has(column)).map((column) => `${tablePrefix}"${column.replaceAll('"', '""')}"`);
    if (resource === "orders") columns.push("order_client.name AS client_name", "order_client.city AS client_city", "(SELECT dn.id FROM delivery_notes dn WHERE dn.order_id=orders.id AND CAST(COALESCE(dn.deleted,0) AS INTEGER)=0 ORDER BY dn.id DESC LIMIT 1) AS delivery_note_id", "(SELECT dn.code FROM delivery_notes dn WHERE dn.order_id=orders.id AND CAST(COALESCE(dn.deleted,0) AS INTEGER)=0 ORDER BY dn.id DESC LIMIT 1) AS delivery_note_code", "order_collection.invoice_id AS collection_invoice_id", "order_collection.invoice_code AS collection_invoice_code", "order_collection.invoice_amount AS collection_invoice_amount", "order_collection.paid_amount AS collection_paid_amount", "order_collection.payment_methods AS collection_payment_methods", "MAX(0,COALESCE(order_collection.invoice_amount,0)-COALESCE(order_collection.paid_amount,0)) AS collection_outstanding_amount", "CASE WHEN order_collection.invoice_id IS NULL THEN 'Sin factura' WHEN COALESCE(order_collection.invoice_status,'') IN ('Cobrada','Pagada') OR COALESCE(order_collection.paid_amount,0)>=COALESCE(order_collection.invoice_amount,0) THEN 'Cobrado' WHEN COALESCE(order_collection.paid_amount,0)>0 THEN 'Cobro parcial' ELSE 'Pendiente de cobro' END AS collection_status");
    if (resource === "clients") columns.push("(SELECT COUNT(*) FROM invoices pending_invoice WHERE pending_invoice.client_id=clients.id AND CAST(COALESCE(pending_invoice.deleted,0) AS INTEGER)=0 AND COALESCE(pending_invoice.status,'Pendiente') NOT IN ('Cobrada','Pagada','Anulada','Proforma') AND COALESCE(pending_invoice.amount,0)-COALESCE((SELECT SUM(payment.amount) FROM payments payment WHERE payment.invoice_id=pending_invoice.id AND CAST(COALESCE(payment.deleted,0) AS INTEGER)=0 AND COALESCE(payment.status,'Aplicado')<>'Anulado' AND payment.voided_at IS NULL),0)>0) AS pending_invoice_count", "(SELECT COALESCE(SUM(MAX(0,COALESCE(pending_invoice.amount,0)-COALESCE((SELECT SUM(payment.amount) FROM payments payment WHERE payment.invoice_id=pending_invoice.id AND CAST(COALESCE(payment.deleted,0) AS INTEGER)=0 AND COALESCE(payment.status,'Aplicado')<>'Anulado' AND payment.voided_at IS NULL),0))),0) FROM invoices pending_invoice WHERE pending_invoice.client_id=clients.id AND CAST(COALESCE(pending_invoice.deleted,0) AS INTEGER)=0 AND COALESCE(pending_invoice.status,'Pendiente') NOT IN ('Cobrada','Pagada','Anulada','Proforma')) AS pending_invoice_total");
    listColumnsCache.set(cacheKey, columns.length ? columns.join(",") : "*");
  }
  return listColumnsCache.get(cacheKey);
}
const ORDER_COLLECTION_JOIN = `LEFT JOIN (
  SELECT order_id,invoice_id,invoice_code,invoice_amount,paid_amount,invoice_status,payment_methods
  FROM (
    SELECT relation.order_id,i.id AS invoice_id,i.code AS invoice_code,i.amount AS invoice_amount,i.status AS invoice_status,
      COALESCE((SELECT SUM(payment.amount) FROM payments payment WHERE payment.invoice_id=i.id AND CAST(COALESCE(payment.deleted,0) AS INTEGER)=0 AND COALESCE(payment.status,'Aplicado')<>'Anulado' AND payment.voided_at IS NULL),0) AS paid_amount,
      (SELECT GROUP_CONCAT(DISTINCT NULLIF(TRIM(payment.method),'')) FROM payments payment WHERE payment.invoice_id=i.id AND CAST(COALESCE(payment.deleted,0) AS INTEGER)=0 AND COALESCE(payment.status,'Aplicado')<>'Anulado' AND payment.voided_at IS NULL) AS payment_methods,
      ROW_NUMBER() OVER (PARTITION BY relation.order_id ORDER BY i.id DESC) AS invoice_rank
    FROM (
      SELECT order_id,invoice_id FROM invoice_orders
      UNION
      SELECT order_id,id AS invoice_id FROM invoices WHERE order_id IS NOT NULL
    ) relation
    JOIN invoices i ON i.id=relation.invoice_id
    WHERE CAST(COALESCE(i.deleted,0) AS INTEGER)=0 AND COALESCE(i.status,'')<>'Anulada'
  ) ranked WHERE invoice_rank=1
) AS order_collection ON order_collection.order_id=orders.id`;
const ORDER_COLLECTION_FIELDS = ",order_collection.invoice_id AS collection_invoice_id,order_collection.invoice_code AS collection_invoice_code,order_collection.invoice_amount AS collection_invoice_amount,order_collection.paid_amount AS collection_paid_amount,order_collection.payment_methods AS collection_payment_methods,MAX(0,COALESCE(order_collection.invoice_amount,0)-COALESCE(order_collection.paid_amount,0)) AS collection_outstanding_amount,CASE WHEN order_collection.invoice_id IS NULL THEN 'Sin factura' WHEN COALESCE(order_collection.invoice_status,'') IN ('Cobrada','Pagada') OR COALESCE(order_collection.paid_amount,0)>=COALESCE(order_collection.invoice_amount,0) THEN 'Cobrado' WHEN COALESCE(order_collection.paid_amount,0)>0 THEN 'Cobro parcial' ELSE 'Pendiente de cobro' END AS collection_status";
function queryBatch(statements) {
  if (remoteMode && typeof db.batch === "function") return db.batch(statements);
  return statements.map(({ sql, args = [] }) => db.prepare(sql).all(...args));
}
function writeBatch(statements) {
  if (!statements.length) return [];
  if (remoteMode && typeof db.batch === "function") return db.batch([{ sql: "BEGIN" }, ...statements, { sql: "COMMIT" }]);
  db.exec("BEGIN");
  try {
    const results = statements.map(({ sql, args = [] }) => db.prepare(sql).run(...args));
    db.exec("COMMIT");
    return results;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}
function invalidateReadCache(resource) {
  for (const key of readCache.keys()) {
    if (key.startsWith(`${resource}:`)) readCache.delete(key);
  }
}
function invalidateRelatedReadCaches(resource) {
  invalidateReadCache(resource);
  if (["orders", "order_lines", "order_line_lots", "inventory_movements", "purchase_orders", "purchase_order_lines", "returns", "shipments", "product_lots"].includes(resource)) {
    invalidateReadCache("products");
    invalidateReadCache("stock");
    invalidateReadCache("product_lots");
  }
  if (["payments", "billing", "invoices", "delivery_notes", "invoice_delivery_notes"].includes(resource)) {
    invalidateReadCache("invoices");
    invalidateReadCache("delivery_notes");
    if (resource === "payments" || resource === "billing" || resource === "invoices") invalidateReadCache("orders");
  }
}
function cachedRows(resource, includeDeleted, includeInactive) {
  const key = `${resource}:${includeDeleted ? 1 : 0}:${includeInactive ? 1 : 0}`;
  const cached = readCache.get(key);
  const maxAge = remoteMode ? REMOTE_READ_CACHE_MS : READ_CACHE_MS;
  if (!cached || Date.now() - cached.createdAt > maxAge || cached.source !== (remoteMode ? "remote" : "local")) {
    if (cached) readCache.delete(key);
    return null;
  }
  return cached.rows;
}
function storeRows(resource, includeDeleted, includeInactive, rows) {
  readCache.set(`${resource}:${includeDeleted ? 1 : 0}:${includeInactive ? 1 : 0}`, { createdAt: Date.now(), rows, source: remoteMode ? "remote" : "local" });
  return rows;
}
function recordAudit(actor, method, resource, action, details = "") {
  try { db.prepare("INSERT INTO audit_logs(actor,method,resource,action,details,created_at) VALUES(?,?,?,?,?,?)").run(actor || "Usuario local", method, resource, action, details, new Date().toISOString()); } catch {}
}

function applyGoodsReceiptStock(receipt, actor, appliedAt = new Date().toISOString()) {
  if (!receipt || Number(receipt.stock_applied || 0) === 1) return false;
  const lines = db.prepare("SELECT * FROM goods_receipt_lines WHERE receipt_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id").all(Number(receipt.id));
  const insertMovement = db.prepare("INSERT INTO inventory_movements(product_id,warehouse_id,movement_type,quantity,reference,movement_date,notes,receipt_id,created_by) VALUES(?,?,?,?,?,?,?,?,?)");
  const findLot = db.prepare("SELECT id FROM product_lots WHERE product_id=? AND lot_code=? AND (warehouse_id=? OR warehouse_id IS NULL) ORDER BY id LIMIT 1");
  const insertLot = db.prepare("INSERT INTO product_lots(product_id,lot_code,quantity,waste_quantity,expiry_date,received_date,warehouse_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)");
  const updateLot = db.prepare("UPDATE product_lots SET quantity=COALESCE(quantity,0)+?,waste_quantity=COALESCE(waste_quantity,0)+?,expiry_date=COALESCE(?,expiry_date),received_date=COALESCE(?,received_date),warehouse_id=COALESCE(warehouse_id,?),updated_at=? WHERE id=?");
  const updateLineLot = db.prepare("UPDATE goods_receipt_lines SET lot_id=? WHERE id=?");
  const receiptCode = String(receipt.code || `ENT-${receipt.id}`);
  const receiptDate = String(receipt.receipt_date || appliedAt.slice(0, 10));
  const warehouseId = Number(receipt.warehouse_id || 0) || null;
  const ensureReceiptProductActive = (productId, productName) => {
    const product = db.prepare("SELECT id,deleted FROM products WHERE id=?").get(Number(productId));
    if (!product) throw new Error(`No se puede sumar stock: el producto “${productName || `ID ${productId}`}” ya no existe en el catálogo.`);
    if (Number(product.deleted || 0) !== 0) db.prepare("UPDATE products SET deleted='0',deleted_at=NULL,deleted_by=NULL,updated_at=? WHERE id=?").run(appliedAt, Number(productId));
  };
  let stockAddedQuantity = 0;
  for (const line of lines) {
    const received = Math.max(0, Number(line.received_quantity || 0));
    const damaged = Math.min(received, Math.max(0, Number(line.damaged_quantity || 0)));
    const substituted = Math.min(received, Math.max(0, Number(line.substituted_quantity || 0)));
    const wrongProduct = String(line.status || "") === "Producto equivocado";
    const usableOriginal = wrongProduct ? 0 : Math.max(0, received - damaged - substituted);
    if (usableOriginal > 0) {
      ensureReceiptProductActive(line.product_id, line.product_name_snapshot);
      stockAddedQuantity += usableOriginal;
      insertMovement.run(line.product_id, warehouseId, "Entrada", usableOriginal, receiptCode, receiptDate, `Recepción ${receiptCode} · ${line.product_name_snapshot || "Producto"}`, Number(receipt.id), actor);
      db.prepare("UPDATE products SET stock=COALESCE(stock,0)+?,cost_price=CASE WHEN ? > 0 THEN ? ELSE cost_price END,real_cost=CASE WHEN ? > 0 THEN ? ELSE real_cost END,updated_at=? WHERE id=?").run(usableOriginal, Number(line.unit_cost || 0), Number(line.unit_cost || 0), Number(line.unit_cost || 0), Number(line.unit_cost || 0), appliedAt, line.product_id);
    }
    if (!wrongProduct && line.lot_code && (usableOriginal > 0 || damaged > 0)) {
      const existingLot = findLot.get(line.product_id, line.lot_code, warehouseId);
      const lotId = existingLot
        ? Number(existingLot.id)
        : Number(insertLot.run(line.product_id, line.lot_code, usableOriginal, damaged, line.expiry_date, receiptDate, warehouseId, appliedAt, appliedAt).lastInsertRowid);
      if (existingLot) updateLot.run(usableOriginal, damaged, line.expiry_date, receiptDate, warehouseId, appliedAt, lotId);
      updateLineLot.run(lotId, line.id);
    }
    if (line.substitute_product_id && substituted > 0) {
      ensureReceiptProductActive(line.substitute_product_id, line.product_name_snapshot);
      stockAddedQuantity += substituted;
      insertMovement.run(line.substitute_product_id, warehouseId, "Entrada", substituted, receiptCode, receiptDate, `Sustitución en recepción ${receiptCode} · ${line.product_name_snapshot || "Producto"}`, Number(receipt.id), actor);
      db.prepare("UPDATE products SET stock=COALESCE(stock,0)+?,updated_at=? WHERE id=?").run(substituted, appliedAt, line.substitute_product_id);
    }
  }
  db.prepare("UPDATE goods_receipts SET stock_applied=1,stock_added_quantity=?,stock_applied_at=?,stock_applied_by=?,updated_at=? WHERE id=?").run(stockAddedQuantity, appliedAt, actor, appliedAt, Number(receipt.id));
  invalidateRelatedReadCaches("inventory_movements");
  invalidateReadCache("products");
  return true;
}
function vehicleMaintenanceState(vehicle) {
  const today = new Date();
  const todayText = today.toISOString().slice(0, 10);
  const dueDate = String(vehicle?.next_maintenance_date || "").slice(0, 10);
  const currentKm = Number(vehicle?.odometer_km || 0);
  const dueKm = Number(vehicle?.next_maintenance_km || 0);
  const kmRemaining = dueKm > 0 ? dueKm - currentKm : null;
  const dateRemaining = dueDate ? Math.ceil((new Date(`${dueDate}T00:00:00`).getTime() - new Date(`${todayText}T00:00:00`).getTime()) / 86400000) : null;
  const kmDue = kmRemaining !== null && kmRemaining <= 0;
  const dateDue = dateRemaining !== null && dateRemaining <= 0;
  const kmSoon = kmRemaining !== null && kmRemaining <= 1000;
  const dateSoon = dateRemaining !== null && dateRemaining <= 14;
  const alert = kmDue || dateDue ? "Mantenimiento vencido" : kmSoon || dateSoon ? "Mantenimiento próximo" : "Al día";
  return { maintenance_status: alert, maintenance_alert: alert !== "Al día", km_remaining: kmRemaining, days_remaining: dateRemaining };
}
function addDaysDate(value, days) {
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  date.setDate(date.getDate() + Math.max(1, Number(days || 1)));
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}
function addCalendarDays(value, days) {
  const date = new Date(String(value).slice(0, 10) + "T00:00:00");
  if (Number.isNaN(date.getTime())) return null;
  date.setDate(date.getDate() + Math.max(0, Number(days || 0)));
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}
function paymentTermsDays(value) {
  const text = String(value || "").trim().toLocaleLowerCase();
  if (!text || /contado|inmediato|recibo inmediato|contra entrega/.test(text)) return 0;
  const numbers = [...text.matchAll(/\d+(?:[.,]\d+)?/g)].map((match) => Number(String(match[0]).replace(",", "."))).filter(Number.isFinite);
  return numbers.length ? Math.max(0, Math.round(Math.max(...numbers))) : 30;
}
function purchasePaymentInfo(row) {
  const supplier = row?.supplier_id
    ? db.prepare("SELECT id,name,payment_terms FROM suppliers WHERE id=?").get(Number(row.supplier_id))
    : null;
  const terms = String(row?.payment_terms_snapshot || supplier?.payment_terms || "30 días").trim() || "30 días";
  const invoiceDate = String(row?.invoice_date || row?.order_date || row?.created_at || "").slice(0, 10) || null;
  const dueDate = String(row?.payment_due_date || "").slice(0, 10) || addCalendarDays(invoiceDate, paymentTermsDays(terms));
  const paymentStatus = String(row?.payment_status || "Pendiente").trim() || "Pendiente";
  const today = new Date().toISOString().slice(0, 10);
  const daysRemaining = dueDate ? Math.round((new Date(String(dueDate) + "T00:00:00").getTime() - new Date(String(today) + "T00:00:00").getTime()) / 86400000) : null;
  const dueState = paymentStatus === "Pagada"
    ? "Pagada"
    : daysRemaining !== null && daysRemaining < 0
      ? "Vencida"
      : daysRemaining === 0
        ? "Vence hoy"
        : daysRemaining !== null && daysRemaining <= 7
          ? "Próxima"
          : "Pendiente";
  return {
    supplier_name: row?.supplier_name || supplier?.name || "Proveedor no indicado",
    supplier_payment_terms: supplier?.payment_terms || terms,
    payment_terms_display: terms,
    invoice_date: invoiceDate,
    payment_due_date: dueDate,
    payment_status: paymentStatus,
    payment_due_state: dueState,
    payment_days_remaining: daysRemaining,
  };
}
function enrichPurchaseOrder(row) {
  return { ...row, ...purchasePaymentInfo(row) };
}
const purchaseOrderReceiptFields = `
  (SELECT gr.id FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_id,
  (SELECT gr.code FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_code,
  (SELECT gr.status FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_status,
  (SELECT gr.validation_status FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_validation_status,
  (SELECT gr.stock_applied FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_stock_applied,
  (SELECT gr.stock_added_quantity FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_stock_added_quantity,
  (SELECT gr.stock_applied_at FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_stock_applied_at,
  (SELECT gr.stock_applied_by FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_stock_applied_by,
  (SELECT gr.received_by FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_received_by,
  (SELECT gr.validated_by FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_validated_by,
  (SELECT gr.validated_at FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_validated_at,
  (SELECT gr.receipt_date FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.id DESC LIMIT 1) AS receipt_date,
  (SELECT COUNT(*) FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0) AS receipt_count,
  CASE WHEN po.status IN ('Parcialmente recibido','Recibido','Recibida','Recibido con incidencia') AND NOT EXISTS (SELECT 1 FROM goods_receipts gr WHERE gr.purchase_order_id=po.id AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0) THEN 1 ELSE 0 END AS receipt_missing,
  CASE WHEN COALESCE((SELECT SUM(MAX(0,ordered.quantity-COALESCE(received.quantity,0))) FROM (SELECT pol.product_id,SUM(pol.quantity) quantity FROM purchase_order_lines pol WHERE pol.purchase_order_id=po.id AND CAST(COALESCE(pol.deleted,0) AS INTEGER)=0 GROUP BY pol.product_id) ordered LEFT JOIN (SELECT gl.product_id,SUM(CASE WHEN gl.status='Producto equivocado' THEN 0 ELSE MAX(0,COALESCE(gl.received_quantity,0)-COALESCE(gl.damaged_quantity,0)-COALESCE(gl.substituted_quantity,0)) END) quantity FROM goods_receipt_lines gl JOIN goods_receipts gr ON gr.id=gl.receipt_id WHERE gr.purchase_order_id=po.id AND gr.validation_status='Validada' AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0 GROUP BY gl.product_id) received ON received.product_id=ordered.product_id),0)>0.0001 THEN 1 ELSE 0 END AS receipt_remaining,
  (SELECT COUNT(*) FROM purchase_order_lines pol WHERE pol.purchase_order_id=po.id AND CAST(COALESCE(pol.deleted,0) AS INTEGER)=0) AS line_count,
  (SELECT GROUP_CONCAT(line_product.name,' · ') FROM (SELECT p.name FROM purchase_order_lines pol LEFT JOIN products p ON p.id=pol.product_id WHERE pol.purchase_order_id=po.id AND CAST(COALESCE(pol.deleted,0) AS INTEGER)=0 ORDER BY pol.id LIMIT 3) line_product) AS product_summary
`;
function getPurchaseOrderRows() {
  return db.prepare(`SELECT po.*,suppliers.name supplier_name,suppliers.payment_terms supplier_payment_terms,${purchaseOrderReceiptFields} FROM purchase_orders po LEFT JOIN suppliers ON suppliers.id=po.supplier_id WHERE CAST(COALESCE(po.deleted,0) AS INTEGER)=0 ORDER BY po.order_date DESC,po.id DESC LIMIT 500`).all().map(enrichPurchaseOrder);
}
function getPendingPurchaseReceiptOrders() {
  const rows = db.prepare(`
    WITH ordered AS (
      SELECT pol.purchase_order_id,pol.product_id,
        COALESCE(NULLIF(TRIM(pol.quantity_unit),''),NULLIF(TRIM(p.unit),''),'unidad') AS quantity_unit,
        SUM(COALESCE(pol.quantity,0)) AS ordered_quantity,
        MIN(COALESCE(pol.unit_cost,0)) AS unit_cost
      FROM purchase_order_lines pol
      LEFT JOIN products p ON p.id=pol.product_id
      WHERE CAST(COALESCE(pol.deleted,0) AS INTEGER)=0
      GROUP BY pol.purchase_order_id,pol.product_id,COALESCE(NULLIF(TRIM(pol.quantity_unit),''),NULLIF(TRIM(p.unit),''),'unidad')
    ), received AS (
      SELECT gr.purchase_order_id,gl.product_id,
        COALESCE(NULLIF(TRIM(gl.quantity_unit),''),NULLIF(TRIM(p.unit),''),'unidad') AS quantity_unit,
        SUM(CASE WHEN gl.status='Producto equivocado' THEN 0 ELSE MAX(0,COALESCE(gl.received_quantity,0)-COALESCE(gl.damaged_quantity,0)-COALESCE(gl.substituted_quantity,0)) END) AS received_good_quantity
      FROM goods_receipt_lines gl
      JOIN goods_receipts gr ON gr.id=gl.receipt_id
      LEFT JOIN products p ON p.id=gl.product_id
      WHERE gr.validation_status='Validada'
        AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0
        AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0
      GROUP BY gr.purchase_order_id,gl.product_id,COALESCE(NULLIF(TRIM(gl.quantity_unit),''),NULLIF(TRIM(p.unit),''),'unidad')
    )
    SELECT po.id,po.code,po.title,po.supplier_id,s.name AS supplier_name,po.status,
      po.order_date,po.expected_date,po.notes,po.delivery_warehouse_id,po.delivery_address,po.delivery_city,ordered.product_id,p.name AS product_name,p.sku,
      ordered.quantity_unit,ordered.ordered_quantity,COALESCE(received.received_good_quantity,0) AS received_good_quantity,
      MAX(0,ordered.ordered_quantity-COALESCE(received.received_good_quantity,0)) AS remaining_quantity,
      ordered.unit_cost,pending_receipt.id AS pending_receipt_id,pending_receipt.code AS pending_receipt_code
    FROM purchase_orders po
    JOIN suppliers s ON s.id=po.supplier_id
    JOIN ordered ON ordered.purchase_order_id=po.id
    JOIN products p ON p.id=ordered.product_id
    LEFT JOIN received ON received.purchase_order_id=po.id
      AND received.product_id=ordered.product_id AND received.quantity_unit=ordered.quantity_unit
    LEFT JOIN (
      SELECT purchase_order_id,MIN(id) AS id,MIN(code) AS code
      FROM goods_receipts
      WHERE validation_status='Pendiente' AND CAST(COALESCE(deleted,0) AS INTEGER)=0
      GROUP BY purchase_order_id
    ) pending_receipt ON pending_receipt.purchase_order_id=po.id
    WHERE po.status IN ('Enviado','Pedido','En tránsito','Parcialmente recibido','Recibido con incidencia')
      AND CAST(COALESCE(po.deleted,0) AS INTEGER)=0
      AND MAX(0,ordered.ordered_quantity-COALESCE(received.received_good_quantity,0))>0
    ORDER BY CASE WHEN po.expected_date IS NULL OR TRIM(po.expected_date)='' THEN 1 ELSE 0 END,
      po.expected_date,po.order_date,po.id,product_name
  `).all();
  const orders = new Map();
  for (const row of rows) {
    let order = orders.get(Number(row.id));
    if (!order) {
      order = { id: Number(row.id), code: row.code, title: row.title, supplier_id: Number(row.supplier_id), supplier_name: row.supplier_name, status: row.status, order_date: row.order_date, expected_date: row.expected_date, notes: row.notes, delivery_warehouse_id: row.delivery_warehouse_id ? Number(row.delivery_warehouse_id) : null, delivery_address: row.delivery_address || "", delivery_city: row.delivery_city || "", pending_receipt_id: row.pending_receipt_id ? Number(row.pending_receipt_id) : null, pending_receipt_code: row.pending_receipt_code || "", lines: [], remaining_units: 0 };
      orders.set(Number(row.id), order);
    }
    const line = { product_id: Number(row.product_id), product_name: row.product_name, sku: row.sku, quantity_unit: row.quantity_unit, ordered_quantity: Number(row.ordered_quantity || 0), received_good_quantity: Number(row.received_good_quantity || 0), remaining_quantity: Number(row.remaining_quantity || 0), unit_cost: Number(row.unit_cost || 0) };
    order.lines.push(line);
    order.remaining_units += line.remaining_quantity;
  }
  return [...orders.values()];
}
function getVehicleWithMetrics(id) {
  const vehicle = db.prepare("SELECT * FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(id));
  if (!vehicle) return null;
  const trips = db.prepare("SELECT * FROM vehicle_trips WHERE vehicle_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY route_date DESC,id DESC LIMIT 30").all(Number(id));
  const refuels = db.prepare("SELECT * FROM vehicle_refuels WHERE vehicle_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY fuel_date DESC,id DESC LIMIT 10").all(Number(id));
  return { ...vehicle, ...vehicleMaintenanceState(vehicle), total_trip_km: trips.reduce((total, trip) => total + Number(trip.distance_km || 0), 0), total_fuel_liters: refuels.reduce((total, fuel) => total + Number(fuel.liters || 0), 0), total_fuel_amount: refuels.reduce((total, fuel) => total + Number(fuel.amount || 0), 0), trips, refuels };
}
function getVehicleList() {
  return db.prepare("SELECT v.*,COALESCE((SELECT SUM(vr.liters) FROM vehicle_refuels vr WHERE vr.vehicle_id=v.id AND CAST(COALESCE(vr.deleted,0) AS INTEGER)=0),0) total_fuel_liters,COALESCE((SELECT SUM(vr.amount) FROM vehicle_refuels vr WHERE vr.vehicle_id=v.id AND CAST(COALESCE(vr.deleted,0) AS INTEGER)=0),0) total_fuel_amount FROM vehicles v WHERE CAST(COALESCE(v.deleted,0) AS INTEGER)=0 ORDER BY CAST(COALESCE(v.active,1) AS INTEGER) DESC,v.name,v.id").all().map((vehicle) => ({ ...vehicle, ...vehicleMaintenanceState(vehicle) }));
}
function updateVehicleOdometer(vehicleId, candidateKm) {
  const km = Number(candidateKm);
  if (!Number.isFinite(km) || km < 0) return;
  db.prepare("UPDATE vehicles SET odometer_km=MAX(COALESCE(odometer_km,0),?),updated_at=? WHERE id=?").run(km, new Date().toISOString(), Number(vehicleId));
}
function executeScheduledTask(task) {
  const text = String(task.action_text || "").trim();
  let result = "Acción registrada";
  if (/\bbackup\b|copia\s+de\s+seguridad/i.test(text)) {
    const snapshot = createBackupSnapshot(task.created_by || "Sistema");
    result = `Copia creada: ${snapshot.code}`;
  }
  const note = text.match(/(?:nota|recordatorio)\s*[:\-]?\s*(.+?)(?:\s*\|\s*(.+))?$/i);
  if (note) {
    const title = note[1].trim(), content = (note[2] || "Tarea programada por el asistente").trim();
    const now = new Date().toISOString();
    const existing = db.prepare("SELECT id FROM notes WHERE module='Tareas programadas' AND title=? AND date(created_at)=date(?) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(title, now);
    if (existing) result = `Nota ya existente: ${title}`;
    else {
      db.prepare("INSERT INTO notes(title,content,priority,module,important,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(title, content, "Normal", "Tareas programadas", 1, now, now);
      result = `Nota creada: ${title}`;
    }
  }
  const now = new Date().toISOString();
  const createAutomationNote = (title, content, priority, module, recordId) => {
    const existing = db.prepare("SELECT id FROM notes WHERE module=? AND record_id=? AND title=? AND date(created_at)=date(?) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(module, Number(recordId || 0), title, now);
    if (existing) return false;
    db.prepare("INSERT INTO notes(title,content,priority,module,record_id,important,created_at,updated_at,created_by) VALUES(?,?,?,?,?,?,?,?,?)").run(title, content, priority, module, Number(recordId || 0) || null, 1, now, now, task.created_by || "Sistema");
    return true;
  };
  if (/factura(?:s)?\s+vencida|cobro\s+vencido/i.test(text)) {
    const overdue = db.prepare("SELECT i.id,i.code,i.amount,i.due_date,c.name client_name FROM invoices i LEFT JOIN clients c ON c.id=i.client_id WHERE CAST(COALESCE(i.deleted,0) AS INTEGER)=0 AND COALESCE(i.status,'Pendiente') NOT IN ('Cobrada','Pagada','Anulada') AND date(COALESCE(i.due_date,i.issue_date,i.created_at)) < date(?) ORDER BY date(COALESCE(i.due_date,i.issue_date,i.created_at)) ASC LIMIT 50").all(now.slice(0, 10));
    let created = 0;
    for (const invoice of overdue) if (createAutomationNote(`Factura vencida · ${invoice.code}`, `${invoice.client_name || "Cliente sin asignar"} tiene pendiente ${Number(invoice.amount || 0).toLocaleString("es-ES", { style: "currency", currency: "EUR" })}. Fecha de vencimiento: ${invoice.due_date || "no indicada"}.`, "Urgente", "Facturas", invoice.id)) created += 1;
    result = `${created} avisos de facturas vencidas creados${overdue.length ? ` · ${overdue.length} vencidas detectadas` : ""}`;
  }
  if (/cliente(?:s)?\s+(?:nuevo|web)|registro(?:s)?\s+web/i.test(text)) {
    const registrations = db.prepare("SELECT id,company_name,contact_name,email FROM web_registrations WHERE COALESCE(status,'Pendiente de validar')='Pendiente de validar' ORDER BY id DESC LIMIT 50").all();
    let created = 0;
    for (const registration of registrations) if (createAutomationNote(`Nuevo cliente web · ${registration.company_name}`, `Revisar el registro de ${registration.contact_name || registration.email}. Valida sus datos y decide si crear el acceso de cliente.`, "Alta", "Clientes web", registration.id)) created += 1;
    result = `${created} avisos de clientes web creados${registrations.length ? ` · ${registrations.length} pendientes` : ""}`;
  }
  if (/ubicaci(?:ó|o)n(?:es)?\s+(?:pendiente|no verificada)|verificar\s+ubicaci/i.test(text)) {
    const lines = db.prepare("SELECT grl.id,gr.code receipt_code,grl.product_name_snapshot FROM goods_receipt_lines grl JOIN goods_receipts gr ON gr.id=grl.receipt_id WHERE CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(grl.deleted,0) AS INTEGER)=0 AND COALESCE(grl.location_verified_status,'Pendiente')='Pendiente' LIMIT 50").all();
    let created = 0;
    for (const line of lines) if (createAutomationNote(`Ubicación pendiente · ${line.product_name_snapshot || "Producto"}`, `Verifica la ubicación de ${line.product_name_snapshot || "este producto"} en la entrada ${line.receipt_code || "sin código"}.`, "Alta", "Entradas", line.id)) created += 1;
    result = `${created} avisos de ubicaciones pendientes creados${lines.length ? ` · ${lines.length} pendientes` : ""}`;
  }
  let next = null, status = task.status;
  if (task.schedule_type === "Recurrente") {
    const recurrence = String(task.recurrence || "diaria").toLowerCase();
    const intervalHours = recurrence.includes("12") || recurrence.includes("doce") ? 12 : null;
    const days = recurrence.includes("semana") || recurrence.includes("lunes") || recurrence.includes("martes") || recurrence.includes("miércoles") || recurrence.includes("miercoles") || recurrence.includes("jueves") || recurrence.includes("viernes") ? 7 : 1;
    next = new Date(Date.now() + (intervalHours ? intervalHours * 3600000 : days * 86400000)).toISOString();
  } else status = "Completada";
  db.prepare("UPDATE scheduled_tasks SET status=?,last_run=?,last_result=?,next_run=?,updated_at=? WHERE id=?").run(status, now, result, next, now, task.id);
  recordAudit(task.created_by || "Tareas programadas", "TASK", `scheduled_tasks/${task.id}`, "Ejecución", result);
}
function runScheduledTasks() {
  const now = new Date().toISOString();
  const due = db.prepare("SELECT * FROM scheduled_tasks WHERE status='Activa' AND next_run IS NOT NULL AND next_run<=?").all(now);
  for (const task of due) { try { executeScheduledTask(task); } catch (e) { db.prepare("UPDATE scheduled_tasks SET last_run=?,last_result=?,updated_at=? WHERE id=?").run(now, `Error: ${e.message}`, now, task.id); } }
}
function restoreSnapshotData(snapshot, actor) {
  if (!snapshot || snapshot.format !== "excluvas-turso-backup" || !snapshot.tables || typeof snapshot.tables !== "object") throw new Error("La copia no tiene un formato válido");
  const excluded = new Set(["users", "audit_logs"]);
  const statements = [{ sql: "PRAGMA foreign_keys=OFF" }, ...[...backupTables].reverse().filter((table) => !excluded.has(table) && snapshot.tables[table]).map((table) => ({ sql: `DELETE FROM ${table}` }))];
  let inserted = 0;
  for (const table of backupTables) {
    if (excluded.has(table) || !Array.isArray(snapshot.tables[table]) || !snapshot.tables[table].length) continue;
    const available = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((item) => String(item.name || "")));
    for (const row of snapshot.tables[table]) {
      const columns = Object.keys(row).filter((column) => available.has(column));
      if (!columns.length) continue;
      statements.push({ sql: `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`, args: columns.map((column) => row[column]) });
      inserted += 1;
    }
  }
  statements.push({ sql: "PRAGMA foreign_keys=ON" });
  if (remoteMode) db.batch([{ sql: "BEGIN" }, ...statements, { sql: "COMMIT" }]);
  else {
    db.exec("PRAGMA foreign_keys=OFF; BEGIN");
    try {
      for (const statement of statements) {
        if (/^PRAGMA/i.test(statement.sql)) continue;
        db.prepare(statement.sql).run(...(statement.args || []));
      }
      db.exec("COMMIT; PRAGMA foreign_keys=ON");
    } catch (error) { try { db.exec("ROLLBACK; PRAGMA foreign_keys=ON"); } catch {} throw error; }
  }
  db.prepare("INSERT INTO audit_logs(actor,method,resource,action,details,created_at) VALUES(?,?,?,?,?,?)").run(actor, "POST", "backups", "Restauración de copia", JSON.stringify({ source: snapshot.source, tables: Object.keys(snapshot.tables).length, inserted }), new Date().toISOString());
  return inserted;
}
function buildRouteWithStops(route, stops, vehicle, vehicleTrip) {
  const coordinates = stops.filter((stop) => stop.latitude != null && stop.longitude != null).map((stop) => `${stop.latitude},${stop.longitude}`);
  const mapsUrl = coordinates.length ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(route.origin_address || coordinates[0])}&destination=${encodeURIComponent(coordinates[coordinates.length - 1])}${coordinates.length > 2 ? `&waypoints=${encodeURIComponent(coordinates.slice(0, -1).join("|"))}` : ""}` : "";
  const parseTime = (value) => {
    const match = String(value || "").match(/(?:T|^|\s)(\d{1,2}):(\d{2})/);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  };
  const totalDistanceKm = stops.reduce((total, stop) => total + Number(stop.distance_km || 0), 0);
  const warnings = [];
  let elapsedMinutes = 0;
  const departureMinutes = 8 * 60;
  for (const stop of stops) {
    elapsedMinutes += Number(stop.distance_km || 0) * 2;
    const opening = parseTime(stop.opening_time);
    const closing = parseTime(stop.closing_time);
    const arrival = departureMinutes + elapsedMinutes;
    if (opening !== null && closing !== null && closing < opening) warnings.push({ stop_id: stop.id, position: stop.position, client_name: stop.client_name, message: "Horario inválido: el cierre es anterior a la apertura." });
    else if (closing !== null && arrival > closing) warnings.push({ stop_id: stop.id, position: stop.position, client_name: stop.client_name, message: `Llegada estimada fuera de horario (${Math.floor(arrival / 60).toString().padStart(2, "0")}:${String(Math.round(arrival % 60)).padStart(2, "0")}).` });
    else if (opening !== null && arrival < opening) elapsedMinutes += opening - arrival;
    elapsedMinutes += 15;
  }
  return { ...route, vehicle_name: vehicle?.name || "", vehicle_plate: vehicle?.plate || "", vehicle: route.vehicle || vehicle?.plate || vehicle?.name || "", vehicle_summary: vehicle ? { ...vehicle, ...vehicleMaintenanceState(vehicle) } : null, vehicle_trip: vehicleTrip, stops, maps_url: mapsUrl, total_distance_km: Number(totalDistanceKm.toFixed(1)), estimated_minutes: Math.max(0, Math.round(elapsedMinutes)), time_window_warnings: warnings };
}
function getRouteWithStops(id) {
  const route = db.prepare("SELECT * FROM delivery_routes WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(id));
  if (!route) return null;
  const stops = db.prepare("SELECT drs.* FROM delivery_route_stops drs JOIN shipments s ON s.id=drs.shipment_id AND CAST(COALESCE(s.deleted,0) AS INTEGER)=0 AND COALESCE(s.status,'')<>'Cancelado' LEFT JOIN orders o ON o.id=s.order_id WHERE drs.route_id=? AND CAST(COALESCE(drs.deleted,0) AS INTEGER)=0 AND COALESCE(o.status,'')<>'Cancelado' ORDER BY drs.position").all(Number(id));
  const vehicle = route.vehicle_id ? db.prepare("SELECT * FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(route.vehicle_id)) : null;
  const vehicleTrip = db.prepare("SELECT * FROM vehicle_trips WHERE route_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(Number(id));
  return buildRouteWithStops(route, stops, vehicle, vehicleTrip);
}
function getRoutesWithStops(routeRows) {
  if (!routeRows.length) return [];
  const routeIds = routeRows.map((route) => Number(route.id)).filter(Boolean);
  const routeMarks = routeIds.map(() => "?").join(",");
  const vehicleIds = [...new Set(routeRows.map((route) => Number(route.vehicle_id || 0)).filter(Boolean))];
  const vehicleMarks = vehicleIds.map(() => "?").join(",");
  const statements = [
    { sql: `SELECT drs.* FROM delivery_route_stops drs JOIN shipments s ON s.id=drs.shipment_id AND CAST(COALESCE(s.deleted,0) AS INTEGER)=0 AND COALESCE(s.status,'')<>'Cancelado' LEFT JOIN orders o ON o.id=s.order_id WHERE drs.route_id IN (${routeMarks}) AND CAST(COALESCE(drs.deleted,0) AS INTEGER)=0 AND COALESCE(o.status,'')<>'Cancelado' ORDER BY drs.route_id,drs.position`, args: routeIds },
    { sql: vehicleIds.length ? `SELECT * FROM vehicles WHERE id IN (${vehicleMarks}) AND CAST(COALESCE(deleted,0) AS INTEGER)=0` : "SELECT * FROM vehicles WHERE 1=0", args: vehicleIds },
    { sql: `SELECT * FROM vehicle_trips WHERE route_id IN (${routeMarks}) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY route_id,id DESC`, args: routeIds },
  ];
  const [stops, vehicles, trips] = queryBatch(statements);
  const stopsByRoute = new Map();
  for (const stop of stops) {
    const key = Number(stop.route_id);
    const list = stopsByRoute.get(key) || [];
    list.push(stop);
    stopsByRoute.set(key, list);
  }
  const vehiclesById = new Map(vehicles.map((vehicle) => [Number(vehicle.id), vehicle]));
  const tripsByRoute = new Map();
  for (const trip of trips) if (!tripsByRoute.has(Number(trip.route_id))) tripsByRoute.set(Number(trip.route_id), trip);
  return routeRows.map((route) => buildRouteWithStops(route, stopsByRoute.get(Number(route.id)) || [], vehiclesById.get(Number(route.vehicle_id || 0)) || null, tripsByRoute.get(Number(route.id)) || null));
}
function getRouteCloseSummary(routeId) {
  const stops = db.prepare("SELECT drs.id,drs.shipment_id,drs.status FROM delivery_route_stops drs JOIN shipments s ON s.id=drs.shipment_id AND CAST(COALESCE(s.deleted,0) AS INTEGER)=0 AND COALESCE(s.status,'')<>'Cancelado' LEFT JOIN orders o ON o.id=s.order_id WHERE drs.route_id=? AND CAST(COALESCE(drs.deleted,0) AS INTEGER)=0 AND COALESCE(o.status,'')<>'Cancelado' ORDER BY drs.position").all(Number(routeId));
  const shipmentIds = stops.map((stop) => Number(stop.shipment_id)).filter(Boolean);
  const shipments = shipmentIds.length ? db.prepare(`SELECT id,payment_received_status,payment_received_amount,payment_received_method FROM shipments WHERE id IN (${shipmentIds.map(() => "?").join(",")}) AND CAST(COALESCE(deleted,0) AS INTEGER)=0`).all(...shipmentIds) : [];
  const paymentTotals = { cash: 0, card: 0, transfer: 0, other: 0 };
  for (const shipment of shipments) {
    if (String(shipment.payment_received_status || "") !== "Recibido") continue;
    const amount = Number(shipment.payment_received_amount || 0);
    const method = String(shipment.payment_received_method || "").toLowerCase();
    if (method.includes("efectivo")) paymentTotals.cash += amount;
    else if (method.includes("tarjeta")) paymentTotals.card += amount;
    else if (method.includes("transfer")) paymentTotals.transfer += amount;
    else paymentTotals.other += amount;
  }
  return {
    deliveries_total: stops.length,
    delivered_total: stops.filter((stop) => ["Entregado", "Completada"].includes(String(stop.status || ""))).length,
    incident_total: stops.filter((stop) => String(stop.status || "") === "Incidencia").length,
    pending_total: stops.filter((stop) => !["Entregado", "Completada", "Incidencia"].includes(String(stop.status || ""))).length,
    cash_total: Number(paymentTotals.cash.toFixed(2)),
    card_total: Number(paymentTotals.card.toFixed(2)),
    transfer_total: Number(paymentTotals.transfer.toFixed(2)),
    other_total: Number(paymentTotals.other.toFixed(2)),
    total_collected: Number((paymentTotals.cash + paymentTotals.card + paymentTotals.transfer + paymentTotals.other).toFixed(2)),
  };
}
function enrichDailyClosure(row) {
  if (!row) return null;
  const vehicle = row.vehicle_id ? db.prepare("SELECT name,plate FROM vehicles WHERE id=?").get(Number(row.vehicle_id)) : null;
  const distance = Number(row.distance_km || 0);
  const fuelAmount = Number(row.fuel_amount || 0);
  return { ...row, vehicle_name: vehicle?.name || "", vehicle_plate: vehicle?.plate || "", fuel_cost_per_km: distance > 0 ? Number((fuelAmount / distance).toFixed(3)) : 0, payment_summary: { cash: Number(row.cash_total || 0), card: Number(row.card_total || 0), transfer: Number(row.transfer_total || 0), other: Number(row.other_total || 0) } };
}
function ensureShipmentTrackingToken(id) {
  const shipmentId = Number(id);
  if (!Number.isInteger(shipmentId) || shipmentId <= 0) return "";
  const current = db.prepare("SELECT public_tracking_token FROM shipments WHERE id=?").get(shipmentId);
  if (!current) return "";
  const existing = String(current.public_tracking_token || "").trim();
  if (existing) return existing;
  const token = randomBytes(24).toString("base64url");
  db.prepare("UPDATE shipments SET public_tracking_token=? WHERE id=?").run(token, shipmentId);
  invalidateReadCache("shipments");
  return token;
}
function attachShipmentTrackingToken(row) {
  const existing = String(row?.public_tracking_token || "").trim();
  return existing ? { ...row, public_tracking_token: existing } : { ...row, public_tracking_token: ensureShipmentTrackingToken(row?.id) };
}
function attachOrderLineLots(row) {
  const lineId = Number(row?.id || 0);
  const lotAllocations = lineId > 0
    ? db.prepare("SELECT id,lot_id,lot_code,expiry_date,quantity FROM order_line_lots WHERE order_line_id=? ORDER BY id").all(lineId)
    : [];
  return { ...row, lot_allocations: lotAllocations };
}
function attachOrderLineLotsBatch(rows) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const ids = safeRows.map((row) => Number(row?.id || 0)).filter((id) => id > 0);
  if (!ids.length) return safeRows.map((row) => ({ ...row, lot_allocations: [] }));
  const placeholders = ids.map(() => "?").join(",");
  const allocations = db.prepare(`SELECT id,order_line_id,lot_id,lot_code,expiry_date,quantity FROM order_line_lots WHERE order_line_id IN (${placeholders}) ORDER BY id`).all(...ids);
  const byLine = new Map();
  for (const allocation of allocations) {
    const key = Number(allocation.order_line_id);
    const current = byLine.get(key) || [];
    current.push({ id: allocation.id, lot_id: allocation.lot_id, lot_code: allocation.lot_code, expiry_date: allocation.expiry_date, quantity: allocation.quantity });
    byLine.set(key, current);
  }
  return safeRows.map((row) => ({ ...row, lot_allocations: byLine.get(Number(row?.id || 0)) || [] }));
}
function portalSessionSecret() {
  return String(process.env.PORTAL_SESSION_SECRET || process.env.TURSO_AUTH_TOKEN || "exclusivas-inteligentes-portal-session");
}
function createPortalSessionToken(kind, id) {
  const payload = Buffer.from(JSON.stringify({ kind, id: Number(id), exp: Date.now() + 30 * 86400000 })).toString("base64url");
  const signature = createHmac("sha256", portalSessionSecret()).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}
function verifyPortalSessionToken(token) {
  const [payload, signature] = String(token || "").split(".");
  if (!payload || !signature) return null;
  try {
    const expected = createHmac("sha256", portalSessionSecret()).update(payload).digest("base64url");
    if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed?.id || !["cliente", "proveedor"].includes(String(parsed.kind)) || Number(parsed.exp) < Date.now()) return null;
    return { kind: String(parsed.kind), id: Number(parsed.id) };
  } catch { return null; }
}
const portalLoginAttempts = new Map();
function portalLoginKey(req, email) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return `${forwarded || req.socket?.remoteAddress || "unknown"}:${email}`;
}
function portalLoginBlocked(key) {
  const now = Date.now();
  const current = portalLoginAttempts.get(key);
  if (!current || now - current.startedAt > 15 * 60 * 1000) {
    portalLoginAttempts.set(key, { startedAt: now, failures: 0 });
    return false;
  }
  return current.failures >= 5;
}
function recordPortalLoginFailure(key) {
  const current = portalLoginAttempts.get(key) || { startedAt: Date.now(), failures: 0 };
  current.failures += 1;
  portalLoginAttempts.set(key, current);
}
const read = (req) =>
  new Promise((ok) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => ok(s ? JSON.parse(s) : {}));
  });
const readJsonLimited = (req, limitBytes) => new Promise((resolve, reject) => {
  let size = 0;
  const chunks = [];
  let tooLarge = false;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > limitBytes) tooLarge = true;
    else if (!tooLarge) chunks.push(chunk);
  });
  req.on("end", () => {
    if (tooLarge) return reject(new Error("El archivo es demasiado grande para procesarlo."));
    try { resolve(size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
    catch { reject(new Error("La solicitud no tiene un formato válido.")); }
  });
  req.on("error", reject);
});
function normalizeOcrMatch(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("es-ES").replace(/[^a-z0-9]+/g, " ").trim();
}
function ocrSimilarity(left, right) {
  const a = normalizeOcrMatch(left), b = normalizeOcrMatch(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const aTokens = new Set(a.split(/\s+/)), bTokens = new Set(b.split(/\s+/));
  const overlap = [...aTokens].filter((token) => bTokens.has(token)).length / Math.max(aTokens.size, bTokens.size);
  if (a.length > 180 || b.length > 180) return overlap;
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let row = 1; row <= a.length; row += 1) {
    let diagonal = previous[0];
    previous[0] = row;
    for (let column = 1; column <= b.length; column += 1) {
      const above = previous[column];
      previous[column] = Math.min(previous[column] + 1, previous[column - 1] + 1, diagonal + (a[row - 1] === b[column - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  const edit = 1 - previous[b.length] / Math.max(a.length, b.length);
  return Math.max(edit * 0.72 + overlap * 0.28, overlap * 0.9);
}
function findOcrSupplierMatch(name) {
  const suppliers = db.prepare("SELECT id,name FROM suppliers WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(active,1)=1 ORDER BY name COLLATE NOCASE LIMIT 500").all();
  const candidates = suppliers.map((supplier) => ({ id: Number(supplier.id), name: supplier.name, score: ocrSimilarity(name, supplier.name) })).sort((a, b) => b.score - a.score).slice(0, 8);
  return { supplier: candidates[0]?.score >= 0.72 ? candidates[0] : null, candidates };
}
function findOcrProductCandidates(query, supplierId = 0, supplierRef = "") {
  const activeFilter = "CAST(COALESCE(p.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(p.active,1) AS INTEGER)=1 AND LOWER(COALESCE(p.product_status,'Activo')) NOT IN ('inactivo','baja','descatalogado')";
  const products = supplierId
    ? db.prepare(`SELECT p.id,p.name,p.sku,p.unit,p.purchase_format,spa.id alias_id,spa.alias_name,spa.supplier_ref alias_supplier_ref,spa.quantity_unit alias_quantity_unit,spa.units_per_order,ps.supplier_ref product_supplier_ref FROM products p LEFT JOIN supplier_product_aliases spa ON spa.product_id=p.id AND spa.supplier_id=? AND CAST(COALESCE(spa.active,1) AS INTEGER)=1 LEFT JOIN product_suppliers ps ON ps.product_id=p.id AND ps.supplier_id=? AND CAST(COALESCE(ps.active,1) AS INTEGER)=1 WHERE ${activeFilter} ORDER BY p.name COLLATE NOCASE LIMIT 5000`).all(supplierId, supplierId)
    : db.prepare(`SELECT p.id,p.name,p.sku,p.unit,p.purchase_format,NULL alias_id,NULL alias_name,NULL alias_supplier_ref,NULL alias_quantity_unit,1 units_per_order,NULL product_supplier_ref FROM products p WHERE ${activeFilter} ORDER BY p.name COLLATE NOCASE LIMIT 5000`).all();
  const normalizedQuery = normalizeOcrMatch(query), normalizedRef = normalizeOcrMatch(supplierRef);
  return products.map((product) => {
    const ref = String(product.alias_supplier_ref || product.product_supplier_ref || "").trim();
    const refMatch = [product.alias_supplier_ref, product.product_supplier_ref].some((value) => normalizeOcrMatch(value) === normalizedRef) && normalizedRef ? 1 : 0;
    const skuMatch = normalizeOcrMatch(product.sku) === normalizedQuery && normalizedQuery ? 1 : 0;
    const nameScore = Math.max(ocrSimilarity(query, product.alias_name), ocrSimilarity(query, product.name), ocrSimilarity(supplierRef, product.sku));
    const score = Math.max(refMatch, skuMatch, nameScore);
    return { product_id: Number(product.id), product_name: product.name, sku: product.sku || "", quantity_unit: product.alias_quantity_unit || product.purchase_format || product.unit || "unidad", supplier_alias_id: Number(product.alias_id || 0) || null, supplier_ref: ref, alias_name: product.alias_name || "", units_per_order: Number(product.units_per_order || 1), score: Number(score.toFixed(3)) };
  }).sort((a, b) => b.score - a.score || a.product_name.localeCompare(b.product_name, "es")).slice(0, 8);
}
export async function crmApiHandler(req, res) {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, X-Actor, X-Audit-Query",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      });
      return res.end();
    }
    const p = new URL(req.url, "http://local").pathname
      .split("/")
      .filter(Boolean);
    try {
      if (p[1] === "version" && req.method === "GET") {
        return send(res, 200, { ok: true, version: APP_VERSION, environment: process.env.NODE_ENV || "production", database: databaseSource() });
      }
      if (p[1] === "ocr" && p[2] === "purchase-order" && p[3] === "analyze" && req.method === "POST") {
        const contentLength = Number(req.headers["content-length"] || 0);
        if (contentLength > 18 * 1024 * 1024) return send(res, 413, { error: "El documento no puede superar 12 MB." });
        const body = await readJsonLimited(req, 18 * 1024 * 1024).catch((error) => ({ __readError: error.message }));
        if (body.__readError) return send(res, 413, { error: body.__readError });
        const fileBase64 = String(body.file_base64 || "");
        if (Buffer.byteLength(fileBase64, "utf8") > 16 * 1024 * 1024) return send(res, 413, { error: "El documento no puede superar 12 MB." });
        let extracted;
        try { extracted = await extractSupplierPurchaseOrder({ fileName: body.file_name, mimeType: body.mime_type, fileBase64, apiKey: body.api_key, model: body.model }); }
        catch (error) { return send(res, Number(error?.statusCode || 502), { error: error?.message || "Gemini no ha podido leer el documento." }); }
        const supplierMatch = findOcrSupplierMatch(extracted.supplier_name);
        const supplierId = Number(supplierMatch.supplier?.id || 0);
        return send(res, 200, {
          ...extracted,
          supplier_id: supplierId || null,
          supplier_match_score: Number(supplierMatch.supplier?.score || 0),
          supplier_candidates: supplierMatch.candidates,
          lines: extracted.lines.map((line) => ({ ...line, candidates: findOcrProductCandidates(line.supplier_product_name, supplierId, line.supplier_ref) })),
        });
      }
      if (p[1] === "geocode" && req.method === "GET") {
        const requestUrl = new URL(req.url, "http://local");
        const results = await searchGeocodingSuggestions(requestUrl.searchParams.get("address"), requestUrl.searchParams.get("city"), 5);
        return send(res, 200, results.map((item) => ({ place_id: item.place_id, display_name: item.display_name, lat: item.lat, lon: item.lon, address: item.address || {} })));
      }
      if (p[1] === "runtime" && p[2] === "database" && req.method === "GET") {
        return send(res, 200, {
          ok: true,
          mode: remoteMode ? "remote" : "local",
          source: databaseSource(),
          local_ready: localDatabaseReady(),
          turso_configured: Boolean(process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN),
          switch_allowed: process.env.NODE_ENV !== "production" || process.env.DATABASE_MODE_SWITCH === "1",
        });
      }
      if (p[1] === "runtime" && p[2] === "database" && req.method === "POST") {
        if (process.env.NODE_ENV === "production" && process.env.DATABASE_MODE_SWITCH !== "1") return send(res, 403, { error: "El cambio de base de datos está desactivado en producción." });
        const body = await read(req);
        if (body.confirm !== "CAMBIAR_BASE_DATOS") return send(res, 400, { error: "Confirma el cambio de base de datos." });
        try { return send(res, 200, { ok: true, ...selectDatabaseMode(body.mode) }); }
        catch (error) { return send(res, 409, { error: error?.message || "No se pudo cambiar la base de datos." }); }
      }
      const actor = req.headers["x-actor"] || "Usuario local";
      if (p[1] === "supplier_product_aliases" && req.method === "POST") {
        const body = await read(req);
        const supplierId = Number(body.supplier_id || 0), productId = Number(body.product_id || 0);
        const aliasName = String(body.alias_name || "").trim().slice(0, 180);
        const normalizedAlias = aliasName.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("es-ES").replace(/[^a-z0-9]+/g, " ").trim();
        if (!supplierId || !productId || !normalizedAlias) return send(res, 400, { error: "Selecciona proveedor, producto y escribe el alias" });
        if (!db.prepare("SELECT id FROM suppliers WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(supplierId)) return send(res, 400, { error: "El proveedor seleccionado no existe" });
        if (!db.prepare("SELECT id FROM products WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(productId)) return send(res, 400, { error: "El producto seleccionado no existe" });
        const now = new Date().toISOString();
        try {
          const created = db.prepare("INSERT INTO supplier_product_aliases(supplier_id,product_id,alias_name,normalized_alias,supplier_ref,quantity_unit,units_per_order,source,active,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,?,?,?)").run(supplierId, productId, aliasName, normalizedAlias, String(body.supplier_ref || "").trim().slice(0, 120) || null, String(body.quantity_unit || "unidad").trim().slice(0, 40) || "unidad", Math.max(0.0001, Number(body.units_per_order || 1)), String(body.source || "Manual").trim().slice(0, 30), actor, now, now);
          recordAudit(actor, "POST", `supplier_product_aliases/${Number(created.lastInsertRowid)}`, "Crear equivalencia de producto", JSON.stringify({ supplier_id: supplierId, product_id: productId, alias_name: aliasName, source: body.source || "Manual" }));
          invalidateReadCache("supplier_product_aliases");
          return send(res, 201, { id: Number(created.lastInsertRowid), supplier_id: supplierId, product_id: productId, alias_name: aliasName, normalized_alias: normalizedAlias, supplier_ref: String(body.supplier_ref || "").trim() || null, quantity_unit: body.quantity_unit || "unidad", units_per_order: Number(body.units_per_order || 1), source: body.source || "Manual", active: 1, created_by: actor, created_at: now });
        } catch (error) {
          if (String(error?.message || "").includes("UNIQUE")) return send(res, 409, { error: "Este alias ya está registrado para el proveedor" });
          throw error;
        }
      }
      if (p[1] === "customer_recurrent_items" && req.method === "GET") {
        const clientId = Number(new URL(req.url, "http://local").searchParams.get("client_id") || 0);
        if (!Number.isInteger(clientId) || clientId <= 0) return send(res, 400, { error: "Selecciona un cliente válido." });
        if (!db.prepare("SELECT id FROM clients WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(clientId)) return send(res, 404, { error: "El cliente no existe." });
        const rows = db.prepare(`
          WITH ranked_history AS (
            SELECT ol.product_id,ol.quantity,ol.quantity_requested,ol.quantity_unit,ol.units_factor,ol.unit_price,ol.discount,ol.vat,
              COALESCE(o.delivery_date,o.created_at) AS order_date,o.id AS order_id,ol.id AS line_id,
              ROW_NUMBER() OVER (PARTITION BY ol.product_id ORDER BY COALESCE(o.delivery_date,o.created_at,'') DESC,o.id DESC,ol.id DESC) AS line_rank
            FROM order_lines ol
            JOIN orders o ON o.id=ol.order_id
            WHERE o.client_id=?
              AND CAST(COALESCE(o.deleted,0) AS INTEGER)=0
              AND COALESCE(o.status,'') NOT IN ('Cancelado','Anulado','Borrador')
              AND CAST(COALESCE(ol.deleted,0) AS INTEGER)=0
              AND COALESCE(ol.quantity,0)>0
          ), order_history AS (
            SELECT product_id,COUNT(DISTINCT order_id) AS order_count,MAX(order_date) AS last_order_date
            FROM ranked_history GROUP BY product_id
          )
          SELECT p.id AS product_id,p.name,p.sku,p.photo_url,p.photo_thumbnail_url,p.photo_web_url,p.photo_data,
            latest.quantity AS suggested_units,latest.quantity_requested AS last_quantity_requested,
            latest.quantity_unit AS last_quantity_unit,latest.units_factor AS last_units_factor,
            latest.unit_price,latest.discount,latest.vat,
            history.order_count,history.last_order_date
          FROM order_history history
          JOIN ranked_history latest ON latest.product_id=history.product_id AND latest.line_rank=1
          JOIN products p ON p.id=history.product_id
          WHERE CAST(COALESCE(p.deleted,0) AS INTEGER)=0
            AND CAST(COALESCE(p.active,1) AS INTEGER)=1
            AND LOWER(COALESCE(p.product_status,'Activo')) NOT IN ('inactivo','baja','descatalogado')
          ORDER BY history.last_order_date DESC,history.order_count DESC,p.name COLLATE NOCASE
          LIMIT 200
        `).all(clientId);
        return send(res, 200, rows);
      }
      if (p[1] === "supplier_purchase_history" && req.method === "GET") {
        const supplierId = Number(new URL(req.url, "http://local").searchParams.get("supplier_id") || 0);
        if (!Number.isInteger(supplierId) || supplierId <= 0) return send(res, 400, { error: "Selecciona un proveedor válido." });
        if (!db.prepare("SELECT id FROM suppliers WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(supplierId)) return send(res, 404, { error: "El proveedor no existe." });
        const rows = db.prepare(`
          WITH ranked_history AS (
            SELECT pol.product_id,pol.quantity,pol.quantity_unit,pol.unit_cost,pol.supplier_product_name,pol.supplier_ref,pol.supplier_alias_id,po.order_date,po.id AS order_id,pol.id AS line_id,
              ROW_NUMBER() OVER (PARTITION BY pol.product_id ORDER BY COALESCE(po.order_date,'') DESC,po.id DESC,pol.id DESC) AS line_rank
            FROM purchase_order_lines pol
            JOIN purchase_orders po ON po.id=pol.purchase_order_id
            WHERE po.supplier_id=?
              AND po.status IN ('Enviado','Pedido','En tránsito','Parcialmente recibido','Recibido con incidencia','Recibido','Recibida')
              AND CAST(COALESCE(po.deleted,0) AS INTEGER)=0
              AND CAST(COALESCE(pol.deleted,0) AS INTEGER)=0
          ), purchase_history AS (
            SELECT product_id,COUNT(DISTINCT order_id) AS purchase_count,MAX(order_date) AS last_order_date
            FROM ranked_history GROUP BY product_id
          ), candidates AS (
            SELECT product_id FROM purchase_history
            UNION
            SELECT product_id FROM supplier_recurrent_items WHERE supplier_id=? AND CAST(COALESCE(active,1) AS INTEGER)=1
          )
          SELECT p.id AS product_id,p.name,p.sku,
            COALESCE(NULLIF(p.photo_thumbnail_url,''),NULLIF(p.photo_url,''),NULLIF(p.photo_web_url,''),NULLIF(p.photo_data,'')) AS photo_source,
            COALESCE(r.quantity,latest.quantity,1) AS quantity,
            COALESCE(NULLIF(r.quantity_unit,''),NULLIF(latest.quantity_unit,''),NULLIF(p.purchase_format,''),NULLIF(p.unit,''),'unidad') AS quantity_unit,
            COALESCE(r.unit_cost,latest.unit_cost,p.cost_price,0) AS unit_cost,
            r.supplier_alias_id,r.id AS recurrence_id,latest.supplier_product_name,latest.supplier_ref,
            COALESCE(history.purchase_count,0) AS purchase_count,history.last_order_date
          FROM candidates candidate
          JOIN products p ON p.id=candidate.product_id
          LEFT JOIN purchase_history history ON history.product_id=p.id
          LEFT JOIN ranked_history latest ON latest.product_id=p.id AND latest.line_rank=1
          LEFT JOIN supplier_recurrent_items r ON r.supplier_id=? AND r.product_id=p.id AND CAST(COALESCE(r.active,1) AS INTEGER)=1
          WHERE CAST(COALESCE(p.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(p.active,1) AS INTEGER)=1
            AND LOWER(COALESCE(p.product_status,'Activo')) NOT IN ('inactivo','baja','descatalogado')
          ORDER BY CASE WHEN COALESCE(history.purchase_count,0)>0 THEN 0 ELSE 1 END,history.last_order_date DESC,history.purchase_count DESC,p.name COLLATE NOCASE
          LIMIT 200
        `).all(supplierId, supplierId, supplierId);
        return send(res, 200, rows);
      }
      if (p[1] === "supplier_product_aliases" && p[2] && req.method === "PUT") {
        const id = Number(p[2]);
        const existing = db.prepare("SELECT * FROM supplier_product_aliases WHERE id=?").get(id);
        if (!existing) return send(res, 404, { error: "Equivalencia de producto no encontrada" });
        const body = await read(req);
        const supplierId = Number(body.supplier_id || existing.supplier_id), productId = Number(body.product_id || existing.product_id);
        const aliasName = String(body.alias_name ?? existing.alias_name ?? "").trim().slice(0, 180);
        const normalizedAlias = aliasName.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("es-ES").replace(/[^a-z0-9]+/g, " ").trim();
        if (!supplierId || !productId || !normalizedAlias) return send(res, 400, { error: "Selecciona proveedor, producto y escribe el alias" });
        if (!db.prepare("SELECT id FROM suppliers WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(supplierId)) return send(res, 400, { error: "El proveedor seleccionado no existe" });
        if (!db.prepare("SELECT id FROM products WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(productId)) return send(res, 400, { error: "El producto seleccionado no existe" });
        const supplierRef = String(body.supplier_ref ?? existing.supplier_ref ?? "").trim().slice(0, 120) || null;
        const quantityUnit = String(body.quantity_unit ?? existing.quantity_unit ?? "unidad").trim().slice(0, 40) || "unidad";
        const source = String(body.source ?? existing.source ?? "Manual").trim().slice(0, 30) || "Manual";
        const active = Number(body.active ?? existing.active ?? 1) === 1 ? 1 : 0;
        const now = new Date().toISOString();
        try {
          db.prepare("UPDATE supplier_product_aliases SET supplier_id=?,product_id=?,alias_name=?,normalized_alias=?,supplier_ref=?,quantity_unit=?,source=?,active=?,updated_at=? WHERE id=?").run(supplierId, productId, aliasName, normalizedAlias, supplierRef, quantityUnit, source, active, now, id);
          recordAudit(actor, "PUT", `supplier_product_aliases/${id}`, active === Number(existing.active) ? "Actualizar equivalencia de producto" : active ? "Activar equivalencia de producto" : "Desactivar equivalencia de producto", JSON.stringify({ supplier_id: supplierId, product_id: productId, alias_name: aliasName, source, active }));
          invalidateReadCache("supplier_product_aliases");
          return send(res, 200, { ...existing, id, supplier_id: supplierId, product_id: productId, alias_name: aliasName, normalized_alias: normalizedAlias, supplier_ref: supplierRef, quantity_unit: quantityUnit, source, active, updated_at: now });
        } catch (error) {
          if (String(error?.message || "").includes("UNIQUE")) return send(res, 409, { error: "Este alias ya está registrado para el proveedor" });
          throw error;
        }
      }
      if (p[1] === "purchase_orders" && p[2] && p[3] === "detail" && req.method === "GET") {
        const order = db.prepare(`SELECT po.*,s.name supplier_name,s.email supplier_email,s.address supplier_address,s.city supplier_city,${purchaseOrderReceiptFields} FROM purchase_orders po LEFT JOIN suppliers s ON s.id=po.supplier_id WHERE po.id=? AND CAST(COALESCE(po.deleted,0) AS INTEGER)=0`).get(Number(p[2]));
        if (!order) return send(res, 404, { error: "Pedido de compra no encontrado" });
        const lines = db.prepare("SELECT pol.*,p.name product_name,p.sku,MAX(0,pol.quantity-COALESCE((SELECT SUM(CASE WHEN gl.status='Producto equivocado' THEN 0 ELSE MAX(0,COALESCE(gl.received_quantity,0)-COALESCE(gl.damaged_quantity,0)-COALESCE(gl.substituted_quantity,0)) END) FROM goods_receipt_lines gl JOIN goods_receipts gr ON gr.id=gl.receipt_id WHERE gr.purchase_order_id=pol.purchase_order_id AND gl.product_id=pol.product_id AND gr.validation_status='Validada' AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0),0)) remaining_quantity FROM purchase_order_lines pol LEFT JOIN products p ON p.id=pol.product_id WHERE pol.purchase_order_id=? AND CAST(COALESCE(pol.deleted,0) AS INTEGER)=0 ORDER BY pol.id").all(Number(p[2]));
        const observations = db.prepare("SELECT * FROM purchase_order_observations WHERE purchase_order_id=? ORDER BY id DESC LIMIT 100").all(Number(p[2]));
        const attachments = db.prepare("SELECT id,purchase_order_id,file_name,mime_type,file_size,uploaded_by,created_at FROM purchase_order_attachments WHERE purchase_order_id=? ORDER BY id DESC").all(Number(p[2]));
        return send(res, 200, { ...enrichPurchaseOrder(order), lines, observations, attachments });
      }
      if (p[1] === "purchase_orders" && p[2] && p[3] === "attachments" && req.method === "POST") {
        const purchaseOrderId = Number(p[2]);
        const order = db.prepare("SELECT id FROM purchase_orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(purchaseOrderId);
        if (!order) return send(res, 404, { error: "Pedido de compra no encontrado" });
        const body = await read(req);
        const fileName = String(body.file_name || "documento-proveedor.pdf").replace(/[<>:\"/\\|?*\x00-\x1f]/g, "_").slice(0, 180);
        const fileData = String(body.file_data || "");
        const match = fileData.match(/^data:(application\/pdf|image\/jpeg|image\/png|image\/webp);base64,([a-z0-9+/=]+)$/i);
        if (!match) return send(res, 400, { error: "Adjunta un archivo PDF válido. También se permiten imágenes JPG, PNG o WebP." });
        const mimeType = match[1].toLowerCase();
        const encodedFile = match[2];
        const file = Buffer.from(encodedFile, "base64");
        if (!file.length || file.length > 12 * 1024 * 1024) return send(res, 413, { error: "El adjunto debe pesar menos de 12 MB." });
        const validSignature = mimeType === "application/pdf" ? file.subarray(0, 5).toString("ascii") === "%PDF-"
          : mimeType === "image/jpeg" ? file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff
          : mimeType === "image/png" ? file.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
          : file.subarray(0, 4).toString("ascii") === "RIFF" && file.subarray(8, 12).toString("ascii") === "WEBP";
        if (!validSignature) return send(res, 400, { error: "El contenido del fichero no coincide con su formato." });
        const now = new Date().toISOString();
        const created = db.prepare("INSERT INTO purchase_order_attachments(purchase_order_id,file_name,mime_type,file_data,file_size,uploaded_by,created_at) VALUES(?,?,?,?,?,?,?)").run(purchaseOrderId, fileName, mimeType, encodedFile, file.length, actor, now);
        const attachment = { id: Number(created.lastInsertRowid), purchase_order_id: purchaseOrderId, file_name: fileName, mime_type: mimeType, file_size: file.length, uploaded_by: actor, created_at: now };
        recordAudit(actor, "POST", `purchase_orders/${purchaseOrderId}/attachments/${attachment.id}`, "Adjuntar factura de proveedor", JSON.stringify({ file_name: fileName, file_size: file.length }));
        return send(res, 201, attachment);
      }
      if (p[1] === "purchase_order_attachments" && p[2] && p[3] === "file" && req.method === "GET") {
        const attachment = db.prepare("SELECT file_name,mime_type,file_data FROM purchase_order_attachments WHERE id=?").get(Number(p[2]));
        if (!attachment) return send(res, 404, { error: "Adjunto no encontrado" });
        const file = Buffer.from(String(attachment.file_data || ""), "base64");
        const safeName = String(attachment.file_name || "documento-proveedor").replace(/[\r\n\"]+/g, "_");
        res.writeHead(200, { "Content-Type": attachment.mime_type || "application/octet-stream", "Content-Length": file.length, "Content-Disposition": `inline; filename="${safeName}"`, "X-Content-Type-Options": "nosniff" });
        res.end(file);
        return;
      }
      if (p[1] === "purchase_order_attachments" && p[2] && req.method === "DELETE") {
        const attachment = db.prepare("SELECT id,purchase_order_id,file_name FROM purchase_order_attachments WHERE id=?").get(Number(p[2]));
        if (!attachment) return send(res, 404, { error: "Adjunto no encontrado" });
        db.prepare("DELETE FROM purchase_order_attachments WHERE id=?").run(Number(p[2]));
        recordAudit(actor, "DELETE", `purchase_orders/${Number(attachment.purchase_order_id)}/attachments/${Number(attachment.id)}`, "Eliminar factura adjunta del proveedor", String(attachment.file_name || ""));
        return send(res, 200, { ok: true });
      }
      if (p[1] === "purchase_orders" && p[2] && p[3] === "pdf" && req.method === "GET") {
        const order = db.prepare("SELECT po.*,s.name supplier_name,s.tax_id supplier_tax_id,s.external_code supplier_code,s.address supplier_address,s.city supplier_city,s.phone supplier_phone,s.contact supplier_contact,s.email supplier_email,w.name warehouse_name,w.address warehouse_address FROM purchase_orders po LEFT JOIN suppliers s ON s.id=po.supplier_id LEFT JOIN warehouses w ON w.id=po.delivery_warehouse_id WHERE po.id=? AND CAST(COALESCE(po.deleted,0) AS INTEGER)=0").get(Number(p[2]));
        if (!order) return send(res, 404, { error: "Pedido de compra no encontrado" });
        const lines = db.prepare("SELECT pol.*,p.name product_name FROM purchase_order_lines pol LEFT JOIN products p ON p.id=pol.product_id WHERE pol.purchase_order_id=? AND CAST(COALESCE(pol.deleted,0) AS INTEGER)=0 ORDER BY pol.id").all(Number(p[2]));
        return sendPdf(res, createPurchaseOrderPdf(order, lines), `${String(order.code || "pedido-compra").replace(/[^a-zA-Z0-9_-]/g, "_")}.pdf`, "attachment");
      }
      if (p[1] === "purchase_orders" && p[2] && p[3] === "observations" && req.method === "POST") {
        const order = db.prepare("SELECT id FROM purchase_orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(p[2]));
        if (!order) return send(res, 404, { error: "Pedido de compra no encontrado" });
        const body = await read(req);
        const observation = String(body.observation || "").trim().slice(0, 4000);
        if (!observation) return send(res, 400, { error: "Escribe una observación antes de guardarla" });
        const now = new Date().toISOString();
        const created = db.prepare("INSERT INTO purchase_order_observations(purchase_order_id,observation,created_by,created_at) VALUES(?,?,?,?)").run(Number(p[2]), observation, actor, now);
        db.prepare("UPDATE purchase_orders SET updated_at=? WHERE id=?").run(now, Number(p[2]));
        recordAudit(actor, "POST", `purchase_orders/${Number(p[2])}/observations`, "Añadir observación al pedido", observation);
        invalidateRelatedReadCaches("purchase_orders");
        return send(res, 201, { id: Number(created.lastInsertRowid), purchase_order_id: Number(p[2]), observation, created_by: actor, created_at: now });
      }
      if (p[1] === "purchase_orders" && p[2] && p[3] === "email" && req.method === "POST") {
        const order = db.prepare("SELECT po.*,s.name supplier_name,s.tax_id supplier_tax_id,s.external_code supplier_code,s.address supplier_address,s.city supplier_city,s.phone supplier_phone,s.contact supplier_contact,s.email supplier_email,w.name warehouse_name,w.address warehouse_address FROM purchase_orders po LEFT JOIN suppliers s ON s.id=po.supplier_id LEFT JOIN warehouses w ON w.id=po.delivery_warehouse_id WHERE po.id=? AND CAST(COALESCE(po.deleted,0) AS INTEGER)=0").get(Number(p[2]));
        if (!order) return send(res, 404, { error: "Pedido de compra no encontrado" });
        const to = String(order.supplier_email || "").trim();
        if (!to || !to.includes("@")) return send(res, 400, { error: "Añade un email válido a la ficha del proveedor" });
         const emailBody = req.method === "POST" ? await read(req) : {};
         const cancellation = String(emailBody.purpose || "").trim() === "cancellation";
         const reason = String(emailBody.cancellation_reason || "").trim().slice(0, 1000);
         const subject = cancellation ? `Anulación del pedido ${order.code} · Exclusivas Inteligentes` : `Pedido ${order.code} · Exclusivas Inteligentes`;
         const body = cancellation
           ? `Buenos días,\n\nPor favor, considera anulado el pedido ${order.code} de Exclusivas Inteligentes.${reason ? `\n\nMotivo: ${reason}` : ""}\n\nDisculpa las molestias.\n\nUn saludo.`
           : `Buenos días,\n\nAdjuntamos el pedido ${order.code} de Exclusivas Inteligentes.\n\nEntrega prevista: ${order.expected_date || "por confirmar"}.\n\nUn saludo.`;
        const apiKey = String(process.env.RESEND_API_KEY || "").trim();
        const from = String(process.env.RESEND_FROM_EMAIL || "").trim();
        if (!apiKey || !from) return send(res, 200, { mode: "mailto", to, subject, body });
         const lines = cancellation ? [] : db.prepare("SELECT pol.*,p.name product_name FROM purchase_order_lines pol LEFT JOIN products p ON p.id=pol.product_id WHERE pol.purchase_order_id=? AND CAST(COALESCE(pol.deleted,0) AS INTEGER)=0 ORDER BY pol.id").all(Number(p[2]));
         const pdf = cancellation ? null : createPurchaseOrderPdf(order, lines);
         const html = cancellation
           ? `<p>Buenos días,</p><p>Por favor, considera anulado el pedido <strong>${pdfSafeText(order.code)}</strong> de Exclusivas Inteligentes.</p>${reason ? `<p>Motivo: ${pdfSafeText(reason)}</p>` : ""}<p>Disculpa las molestias.</p><p>Un saludo.</p>`
           : `<p>Buenos días,</p><p>Adjuntamos el pedido <strong>${pdfSafeText(order.code)}</strong> de Exclusivas Inteligentes.</p><p>Entrega prevista: ${pdfSafeText(order.expected_date || "por confirmar")}.</p><p>Un saludo.</p>`;
         const response = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ from, to: [to], subject, html, ...(pdf ? { attachments: [{ filename: `${order.code}.pdf`, content: pdf.toString("base64") }] } : {}) }) });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) return send(res, 502, { error: result?.message || result?.error || "El proveedor de correo rechazó el envío" });
        const now = new Date().toISOString();
         if (!cancellation) db.prepare("UPDATE purchase_orders SET status='Enviado',updated_at=? WHERE id=? AND status IN ('Borrador','Pendiente de envío')").run(now, Number(p[2]));
         recordAudit(actor, "POST", `purchase_orders/${Number(p[2])}/email`, cancellation ? "Enviar anulación al proveedor" : "Enviar pedido al proveedor", JSON.stringify({ to, provider_id: result.id || null, purpose: cancellation ? "cancellation" : "order" }));
        invalidateRelatedReadCaches("purchase_orders");
         return send(res, 200, { mode: "resend", to, subject, purpose: cancellation ? "cancellation" : "order", provider_id: result.id || null, sent_at: now });
      }
      if (p[1] === "public" && p[2] === "shipments" && p[3] && req.method === "GET") {
        const trackingToken = decodeURIComponent(String(p[3]));
        const shipment = db.prepare(`
          SELECT s.id,s.code,s.order_id,s.status,s.expected_delivery_at,s.preparation_date,
                 s.address,s.delivery_city,s.packages,s.incidents,
                 s.delivery_window_start,s.delivery_window_end,
                 s.delivery_signature_data,s.delivery_recipient_name,s.delivery_signature_status,
                 s.delivery_signature_at,s.delivery_signature_by,s.delivery_signature_note,s.delivery_attachments_json,
                 c.name AS client_name,cp.name AS location_name,o.code AS order_code
          FROM shipments s
          LEFT JOIN clients c ON c.id=s.client_id
          LEFT JOIN collection_points cp ON cp.id=s.collection_point_id
          LEFT JOIN orders o ON o.id=s.order_id
          WHERE s.public_tracking_token=? AND CAST(COALESCE(s.deleted,0) AS INTEGER)=0
          LIMIT 1`).get(trackingToken);
        if (!shipment) return send(res, 404, { error: "Enlace de seguimiento no válido o caducado" });
        const lines = db.prepare(`
          SELECT ol.product_id,ol.quantity,ol.quantity_requested,ol.quantity_unit,
                 ol.id,ol.prepared_quantity,ol.preparation_status,COALESCE(NULLIF(TRIM(ol.product_name_snapshot),''),p.name) AS product_name
          FROM order_lines ol
          LEFT JOIN products p ON p.id=ol.product_id
          WHERE ol.order_id=? ORDER BY ol.id`).all(Number(shipment.order_id || 0));
        const linesWithLots = attachOrderLineLotsBatch(lines);
        const routeStop = db.prepare(`
          SELECT rs.route_id,rs.position,rs.status stop_status,r.code route_code,r.status route_status,
                 r.vehicle,r.driver,
                 (SELECT COUNT(*) FROM delivery_route_stops all_stops WHERE all_stops.route_id=rs.route_id AND CAST(COALESCE(all_stops.deleted,0) AS INTEGER)=0) total_stops,
                 (SELECT COUNT(*) FROM delivery_route_stops completed_stops WHERE completed_stops.route_id=rs.route_id AND CAST(COALESCE(completed_stops.deleted,0) AS INTEGER)=0 AND completed_stops.status IN ('Entregado','Completada','Incidencia')) completed_stops
          FROM delivery_route_stops rs
          JOIN delivery_routes r ON r.id=rs.route_id AND CAST(COALESCE(r.deleted,0) AS INTEGER)=0
          WHERE rs.shipment_id=? AND CAST(COALESCE(rs.deleted,0) AS INTEGER)=0
          ORDER BY rs.id DESC LIMIT 1`).get(Number(shipment.id));
        const currentPosition = routeStop?.route_id
          ? db.prepare("SELECT latitude,longitude,accuracy_m,speed_mps,heading,recorded_at FROM delivery_route_positions WHERE route_id=? ORDER BY id DESC LIMIT 1").get(Number(routeStop.route_id))
          : null;
        return send(res, 200, {
          shipment: {
            code: shipment.code,
            order_code: shipment.order_code || "",
            status: shipment.status || "Preparando",
            expected_delivery_at: shipment.expected_delivery_at || "",
            preparation_date: shipment.preparation_date || "",
            address: shipment.address || "",
            delivery_city: shipment.delivery_city || "",
            packages: Math.max(1, Number(shipment.packages || 1)),
            incidents: String(shipment.incidents || "").trim(),
            delivery_window_start: shipment.delivery_window_start || "",
            delivery_window_end: shipment.delivery_window_end || "",
            delivery_signature_data: shipment.delivery_signature_data || "",
            delivery_recipient_name: shipment.delivery_recipient_name || "",
            delivery_signature_status: shipment.delivery_signature_status || "Pendiente",
            delivery_signature_at: shipment.delivery_signature_at || "",
            delivery_signature_by: shipment.delivery_signature_by || "",
            delivery_signature_note: shipment.delivery_signature_note || "",
            delivery_attachments_json: shipment.delivery_attachments_json || "[]",
            client_name: shipment.client_name || "Cliente",
            location_name: shipment.location_name || "",
          },
          route: routeStop ? {
            code: routeStop.route_code || "",
            status: routeStop.route_status || "Planificada",
            vehicle: routeStop.vehicle || "",
            driver: routeStop.driver || "",
            position: Number(routeStop.position || 0),
            total_stops: Number(routeStop.total_stops || 0),
            completed_stops: Number(routeStop.completed_stops || 0),
            current_position: currentPosition || null,
          } : null,
          lines: linesWithLots,
        });
      }
      if (p[1] === "documents" && p[2] && p[3] === "share" && p[4] && req.method === "GET") {
        const type = String(p[2]).toLowerCase();
        const config = commercialPdfConfig(type);
        const document = db.prepare(`SELECT id,code,share_token FROM ${config.table} WHERE share_token=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0`).get(String(p[4]));
        if (!document) return send(res, 404, { error: "Enlace de documento no válido o caducado" });
        const prepared = await ensureCommercialDocumentPdf(type, document.id, "Consulta mediante enlace");
        const current = commercialDocumentPdfData(type, document.id);
        const pdf = prepared._pdf || createCommercialDocumentPdf(current, type);
        return sendPdf(res, pdf, `${String(document.code || `${config.prefix}-${document.id}`).replace(/[^a-zA-Z0-9._-]+/g, "-")}.pdf`, "inline");
      }
      if (p[1] === "documents" && p[2] && p[3] && p[4] === "pdf" && req.method === "POST") {
        const type = String(p[2]).toLowerCase();
        const body = await read(req);
        const prepared = await ensureCommercialDocumentPdf(type, Number(p[3]), actor, body.force === true);
        return send(res, 200, { id: prepared.id, code: prepared.code, document_type: type, pdf_url: prepared.pdf_url, pdf_bytes: prepared.pdf_bytes, pdf_generated_at: prepared.pdf_generated_at, pdf_status: prepared.pdf_status, share_token: prepared.share_token, share_url: documentShareUrl(req, type, prepared.share_token) });
      }
      if (p[1] === "invoices" && p[2] === "share" && p[3] && req.method === "GET") {
        const invoice = db.prepare("SELECT id,code,share_token FROM invoices WHERE share_token=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(String(p[3]));
        if (!invoice) return send(res, 404, { error: "Enlace de factura no válido o caducado" });
        const prepared = await ensureInvoicePdf(invoice.id, "Consulta mediante enlace");
        const current = invoicePdfData(invoice.id);
        const pdf = prepared._pdf || createInvoicePdf(current);
        return sendPdf(res, pdf, `${String(invoice.code || `factura-${invoice.id}`).replace(/[^a-zA-Z0-9._-]+/g, "-")}.pdf`, "inline");
      }
      if (p[1] === "invoices" && p[2] && req.method === "POST" && p[3] === "pdf") {
        const body = await read(req);
        const prepared = await ensureInvoicePdf(Number(p[2]), actor, body.force === true);
        return send(res, 200, { id: prepared.id, code: prepared.code, pdf_url: prepared.pdf_url, pdf_bytes: prepared.pdf_bytes, pdf_generated_at: prepared.pdf_generated_at, pdf_status: prepared.pdf_status, share_token: prepared.share_token, share_url: invoiceShareUrl(req, prepared.share_token) });
      }
      if (p[1] === "invoices" && p[2] && req.method === "POST" && p[3] === "email") {
        const body = await read(req);
        const prepared = await ensureInvoicePdf(Number(p[2]), actor, false);
        const invoice = invoicePdfData(Number(p[2]));
        const recipient = String(body.email || invoice?.client_email || "").trim();
        if (!recipient || !recipient.includes("@")) return send(res, 400, { error: "La factura no tiene un email de cliente válido" });
        const shareUrl = invoiceShareUrl(req, prepared.share_token);
        const result = await sendInvoiceEmail(invoice, prepared._pdf || createInvoicePdf(invoice), shareUrl, recipient);
        const now = new Date().toISOString();
        db.prepare("UPDATE invoices SET pdf_email_sent_at=?,pdf_email_to=?,pdf_email_status=?,updated_at=? WHERE id=?").run(result.mode === "resend" ? now : null, recipient, result.mode === "resend" ? "Enviada" : "Preparada para enviar", now, Number(p[2]));
        recordAudit(actor, "POST", `invoices/${Number(p[2])}/email`, result.mode === "resend" ? "Enviar factura por email" : "Preparar email de factura", JSON.stringify({ invoice_id: Number(p[2]), to: recipient, mode: result.mode }));
        invalidateReadCache("invoices");
        return send(res, 200, { ok: true, ...result, pdf_status: prepared.pdf_status });
      }
      // Las consultas automáticas de carga no deben modificar SQLite: en desarrollo
      // provocarían un ciclo de HMR (consulta -> cambio de DB -> recarga -> consulta).
      // Las consultas explícitas pueden marcarse con X-Audit-Query.
      if (p[1] !== "audit_logs" && !(req.method === "POST" && p[1] === "orders") && (req.method !== "GET" || req.headers["x-audit-query"] === "true")) recordAudit(actor, req.method, p.slice(1).join("/") || "inicio", req.method === "GET" ? "Consulta" : req.method === "POST" ? "Alta" : req.method === "PUT" ? "Edición" : req.method === "DELETE" ? "Borrado" : req.method, req.url);
      if (p[1] === "backups" && req.method === "GET" && !p[2]) {
        const rows = db.prepare("SELECT id,code,created_at,created_by,source,tables_json,checksum,status,restored_at,restored_by,size_bytes FROM backup_snapshots ORDER BY id DESC LIMIT 50").all().map((row) => ({ ...row, tables: JSON.parse(row.tables_json || "{}") }));
        return send(res, 200, rows);
      }
      if (p[1] === "backups" && req.method === "POST" && !p[2]) {
        const snapshot = createBackupSnapshot(actor);
        return send(res, 201, { ok: true, snapshot });
      }
      if (p[1] === "backups" && req.method === "GET" && p[2]) {
        const row = db.prepare("SELECT * FROM backup_snapshots WHERE id=?").get(Number(p[2]));
        if (!row) return send(res, 404, { error: "Copia no encontrada" });
        const snapshot = decodeBackupSnapshot(row.data_base64);
        const payload = Buffer.from(JSON.stringify(snapshot, backupReplacer));
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename=${row.code}.backup.json`, "Access-Control-Allow-Origin": "*" });
        return res.end(payload);
      }
      if (p[1] === "backups" && p[3] === "restore" && req.method === "POST") {
        const row = db.prepare("SELECT * FROM backup_snapshots WHERE id=?").get(Number(p[2]));
        if (!row) return send(res, 404, { error: "Copia no encontrada" });
        const body = await read(req);
        if (body.confirm !== "RESTAURAR_TURSO") return send(res, 400, { error: "Confirma la restauración escribiendo RESTAURAR_TURSO" });
        const inserted = restoreSnapshotData(decodeBackupSnapshot(row.data_base64), actor);
        const now = new Date().toISOString();
        db.prepare("UPDATE backup_snapshots SET status='Restaurada',restored_at=?,restored_by=? WHERE id=?").run(now, actor, Number(p[2]));
        return send(res, 200, { ok: true, message: "Copia restaurada sobre los datos operativos. Usuarios e historial se han conservado.", inserted, restored_at: now });
      }
      if (p[1] === "backup" && req.method === "GET") {
        if (remoteMode) {
          const payload = Buffer.from(JSON.stringify(buildBackupSnapshot(actor), backupReplacer));
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename=excluvas-${new Date().toISOString().slice(0, 10)}.backup.json`, "Access-Control-Allow-Origin": "*" });
          return res.end(payload);
        }
        const file = readFileSync(join(dir, "excluvas.sqlite"));
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename=excluvas-${new Date().toISOString().slice(0, 10)}.sqlite`, "Access-Control-Allow-Origin": "*" });
        return res.end(file);
      }
      if (p[1] === "backup" && req.method === "POST") {
        const body = await read(req);
        if (!body?.data) return send(res, 400, { error: "Copia no recibida" });
        if (remoteMode) return send(res, 501, { error: "La restauración sobre Turso no está habilitada todavía: la copia se puede descargar, pero no se aplicará sin una restauración transaccional validada." });
        writeFileSync(join(dir, "excluvas-restore.sqlite"), Buffer.from(body.data, "base64"));
        return send(res, 200, { ok: true, message: "Copia preparada. Reinicia el CRM para aplicar la restauración." });
      }
      if (p[1] === "scheduler" && p[2] === "run" && req.method === "GET") {
        const configuredSecret = String(process.env.CRON_SECRET || "");
        const authorization = String(req.headers.authorization || "");
        if (!configuredSecret || authorization !== `Bearer ${configuredSecret}`) return send(res, 401, { error: "Ejecución programada no autorizada" });
        const now = new Date().toISOString();
        const due = db.prepare("SELECT * FROM scheduled_tasks WHERE status='Activa' AND next_run IS NOT NULL AND next_run<=?").all(now);
        runScheduledTasks();
        return send(res, 200, { ok: true, executed: due.length, executed_at: now });
      }
      if (p[1] === "scheduled_tasks" && p[2] && p[3] === "run" && req.method === "POST") {
        const task = db.prepare("SELECT * FROM scheduled_tasks WHERE id=?").get(Number(p[2]));
        if (!task) return send(res, 404, { error: "Tarea no encontrada" });
        if (task.status !== "Activa") return send(res, 409, { error: "Activa primero la tarea para ejecutarla" });
        try { executeScheduledTask(task); } catch (error) { return send(res, 500, { error: error?.message || "No se pudo ejecutar la tarea" }); }
        return send(res, 200, db.prepare("SELECT * FROM scheduled_tasks WHERE id=?").get(Number(p[2])));
      }
      if (p[1] === "vehicles") {
        if (req.method === "GET" && !p[2]) return send(res, 200, getVehicleList());
        if (req.method === "GET" && p[2]) return send(res, 200, getVehicleWithMetrics(p[2]) || { error: "Vehículo no encontrado" });
        const body = await read(req);
        if (req.method === "POST") {
          const name = String(body.name || body.plate || "").trim();
          if (!name) return send(res, 400, { error: "Indica el nombre o referencia del camión" });
          const now = new Date().toISOString();
          const code = String(body.code || `CAM-${String(Date.now()).slice(-6)}`).trim();
          const odometer = Math.max(0, Number(body.odometer_km || 0));
          const intervalKm = Math.max(1, Number(body.maintenance_interval_km || 30000));
          const intervalDays = Math.max(1, Number(body.maintenance_interval_days || 180));
          const nextKm = body.next_maintenance_km === undefined || body.next_maintenance_km === "" ? odometer + intervalKm : Math.max(0, Number(body.next_maintenance_km));
          const nextDate = String(body.next_maintenance_date || "").slice(0, 10) || addDaysDate(now, intervalDays);
          try {
            const created = db.prepare("INSERT INTO vehicles(code,name,plate,brand,model,active,odometer_km,maintenance_interval_km,maintenance_interval_days,next_maintenance_km,next_maintenance_date,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, name, String(body.plate || "").trim() || null, String(body.brand || "").trim(), String(body.model || "").trim(), Number(body.active ?? 1) ? 1 : 0, odometer, intervalKm, intervalDays, nextKm, nextDate, String(body.notes || "").trim(), now, now);
            recordAudit(actor, "POST", `vehicles/${Number(created.lastInsertRowid)}`, "Crear vehículo", JSON.stringify({ code, plate: body.plate || "" }));
            return send(res, 201, getVehicleWithMetrics(Number(created.lastInsertRowid)));
          } catch (error) { return send(res, 409, { error: error?.message || "No se pudo crear el vehículo" }); }
        }
        if (!p[2]) return send(res, 400, { error: "Indica el vehículo" });
        const id = Number(p[2]);
        const current = db.prepare("SELECT * FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(id);
        if (!current) return send(res, 404, { error: "Vehículo no encontrado" });
        if (req.method === "PUT") {
          const allowed = ["code", "name", "plate", "brand", "model", "active", "odometer_km", "maintenance_interval_km", "maintenance_interval_days", "next_maintenance_km", "next_maintenance_date", "notes"];
          const changes = allowed.filter((key) => body[key] !== undefined);
          if (!changes.length) return send(res, 400, { error: "No hay cambios para guardar" });
          const values = changes.map((key) => key === "plate" ? String(body[key] || "").trim() || null : key === "active" ? (Number(body[key]) ? 1 : 0) : key === "next_maintenance_date" ? String(body[key] || "").slice(0, 10) || null : body[key]);
          try { db.prepare(`UPDATE vehicles SET ${changes.map((key) => `${key}=?`).join(",")},updated_at=? WHERE id=?`).run(...values, new Date().toISOString(), id); } catch (error) { return send(res, 409, { error: error?.message || "No se pudo actualizar el vehículo" }); }
          recordAudit(actor, "PUT", `vehicles/${id}`, "Editar vehículo", JSON.stringify(body));
          return send(res, 200, getVehicleWithMetrics(id));
        }
        if (req.method === "DELETE") {
          const now = new Date().toISOString();
          db.prepare("UPDATE vehicles SET deleted='1',deleted_at=?,deleted_by=?,updated_at=? WHERE id=?").run(now, actor, now, id);
          recordAudit(actor, "DELETE", `vehicles/${id}`, "Dar de baja vehículo");
          return send(res, 200, { ok: true, id });
        }
      }
      if (p[1] === "driver_daily_closures") {
        if (req.method === "GET") {
          const params = new URL(req.url, "http://local").searchParams;
          const conditions = ["CAST(COALESCE(ddc.deleted,0) AS INTEGER)=0"];
          const args = [];
          if (params.get("date")) { conditions.push("ddc.closure_date=?"); args.push(String(params.get("date")).slice(0, 10)); }
          if (params.get("route_id")) { conditions.push("ddc.route_id=?"); args.push(Number(params.get("route_id"))); }
          if (params.get("vehicle_id")) { conditions.push("ddc.vehicle_id=?"); args.push(Number(params.get("vehicle_id"))); }
          const rows = db.prepare(`SELECT ddc.* FROM driver_daily_closures ddc WHERE ${conditions.join(" AND ")} ORDER BY ddc.closure_date DESC,ddc.id DESC LIMIT 200`).all(...args);
          return send(res, 200, rows.map(enrichDailyClosure));
        }
        const body = await read(req);
        const id = Number(p[2] || 0);
        if (req.method === "DELETE") {
          const current = db.prepare("SELECT id FROM driver_daily_closures WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(id);
          if (!current) return send(res, 404, { error: "Cierre diario no encontrado" });
          const now = new Date().toISOString();
          db.prepare("UPDATE driver_daily_closures SET deleted='1',deleted_at=?,deleted_by=?,updated_at=? WHERE id=?").run(now, actor, now, id);
          recordAudit(actor, "DELETE", `driver_daily_closures/${id}`, "Archivar cierre diario");
          return send(res, 200, { ok: true, id });
        }
        if (req.method === "PUT") {
          const current = db.prepare("SELECT * FROM driver_daily_closures WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(id);
          if (!current) return send(res, 404, { error: "Cierre diario no encontrado" });
          const status = String(body.status || "").trim();
          if (!["Pendiente de revisar", "Revisado", "Devuelto"].includes(status)) return send(res, 400, { error: "El estado del cierre no es válido" });
          const now = new Date().toISOString();
          db.prepare("UPDATE driver_daily_closures SET status=?,reviewed_by=?,reviewed_at=?,updated_at=? WHERE id=?").run(status, actor, now, now, id);
          recordAudit(actor, "PUT", `driver_daily_closures/${id}`, "Revisar cierre diario", JSON.stringify({ status }));
          return send(res, 200, enrichDailyClosure(db.prepare("SELECT * FROM driver_daily_closures WHERE id=?").get(id)));
        }
        if (req.method === "POST") {
          const routeId = Number(body.route_id || 0) || null;
          const route = routeId ? db.prepare("SELECT * FROM delivery_routes WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(routeId) : null;
          if (!route) return send(res, 400, { error: "Selecciona una ruta válida para cerrar la jornada" });
          const closureDate = String(body.closure_date || route.route_date || new Date().toISOString()).slice(0, 10);
          if (String(route.route_date || "").slice(0, 10) !== closureDate) return send(res, 400, { error: "La fecha del cierre no coincide con la fecha de la ruta" });
          const vehicleId = Number(body.vehicle_id || route.vehicle_id || 0) || null;
          const vehicle = vehicleId ? db.prepare("SELECT id FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(vehicleId) : null;
          if (!vehicle) return send(res, 400, { error: "La ruta no tiene un camión válido" });
          const kmStart = body.km_start === "" || body.km_start === null || body.km_start === undefined ? null : Number(body.km_start);
          const kmEnd = body.km_end === "" || body.km_end === null || body.km_end === undefined ? null : Number(body.km_end);
          if (!Number.isFinite(kmStart) || !Number.isFinite(kmEnd)) return send(res, 400, { error: "Indica los kilómetros iniciales y finales para cerrar la jornada" });
          if (kmEnd < kmStart) return send(res, 400, { error: "Los kilómetros finales no pueden ser menores que los iniciales" });
          const fuelLiters = Math.max(0, Number(body.fuel_liters || 0));
          const fuelAmount = Math.max(0, Number(body.fuel_amount || 0));
          if (!fuelLiters && !fuelAmount && String(body.fuel_station || body.fuel_reference || "").trim()) return send(res, 400, { error: "Indica litros o importe del gasoil" });
          const summary = getRouteCloseSummary(routeId);
          const cashHandover = body.cash_handover_amount === "" || body.cash_handover_amount === null || body.cash_handover_amount === undefined ? null : Number(body.cash_handover_amount);
          if (cashHandover !== null && (!Number.isFinite(cashHandover) || cashHandover < 0)) return send(res, 400, { error: "El efectivo entregado no es válido" });
          const now = new Date().toISOString();
          const existing = db.prepare("SELECT * FROM driver_daily_closures WHERE route_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(routeId);
          const code = existing?.code || String(body.code || `CIERRE-${closureDate.replaceAll("-", "")}-${routeId}`);
          const distance = Number((kmEnd - kmStart).toFixed(1));
          const values = [closureDate, String(body.driver || route.driver || actor).trim(), vehicleId, routeId, String(route.code || ""), "Pendiente de revisar", summary.deliveries_total, summary.delivered_total, summary.incident_total, summary.pending_total, summary.cash_total, summary.card_total, summary.transfer_total, summary.other_total, summary.total_collected, cashHandover, cashHandover === null ? null : Number((cashHandover - summary.cash_total).toFixed(2)), kmStart, kmEnd, distance, fuelLiters, fuelAmount, String(body.fuel_station || "").trim(), String(body.fuel_reference || "").trim(), String(body.notes || "").trim(), existing?.created_by || actor, existing?.created_at || now, now];
          let closureId;
          if (existing) {
            db.prepare("UPDATE driver_daily_closures SET closure_date=?,driver=?,vehicle_id=?,route_id=?,route_code=?,status=?,deliveries_total=?,delivered_total=?,incident_total=?,pending_total=?,cash_total=?,card_total=?,transfer_total=?,other_total=?,total_collected=?,cash_handover_amount=?,cash_difference=?,km_start=?,km_end=?,distance_km=?,fuel_liters=?,fuel_amount=?,fuel_station=?,fuel_reference=?,notes=?,created_by=?,created_at=?,updated_at=? WHERE id=?").run(...values, Number(existing.id));
            closureId = Number(existing.id);
          } else {
            const created = db.prepare("INSERT INTO driver_daily_closures(code,closure_date,driver,vehicle_id,route_id,route_code,status,deliveries_total,delivered_total,incident_total,pending_total,cash_total,card_total,transfer_total,other_total,total_collected,cash_handover_amount,cash_difference,km_start,km_end,distance_km,fuel_liters,fuel_amount,fuel_station,fuel_reference,notes,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, ...values);
            closureId = Number(created.lastInsertRowid);
          }
          const trip = db.prepare("SELECT * FROM vehicle_trips WHERE route_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(routeId);
          if (trip) db.prepare("UPDATE vehicle_trips SET start_km=?,end_km=?,distance_km=?,status='Completada',updated_at=? WHERE id=?").run(kmStart, kmEnd, distance, now, Number(trip.id));
          updateVehicleOdometer(vehicleId, kmEnd);
          if (fuelLiters || fuelAmount) {
            const fuelNote = `Cierre diario ${code}`;
            const existingFuel = db.prepare("SELECT id FROM vehicle_refuels WHERE vehicle_id=? AND fuel_date=? AND notes=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(vehicleId, closureDate, fuelNote);
            if (existingFuel) db.prepare("UPDATE vehicle_refuels SET trip_id=?,liters=?,amount=?,station=?,ticket_reference=?,odometer_km=?,updated_at=? WHERE id=?").run(trip?.id || null, fuelLiters, fuelAmount, String(body.fuel_station || "").trim(), String(body.fuel_reference || "").trim(), kmEnd, now, Number(existingFuel.id));
            else db.prepare("INSERT INTO vehicle_refuels(vehicle_id,trip_id,fuel_date,station,liters,amount,ticket_reference,odometer_km,notes,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(vehicleId, trip?.id || null, closureDate, String(body.fuel_station || "").trim(), fuelLiters, fuelAmount, String(body.fuel_reference || "").trim(), kmEnd, fuelNote, actor, now, now);
          }
          recordAudit(actor, "POST", `driver_daily_closures/${closureId}`, "Cerrar jornada de reparto", JSON.stringify({ route_id: routeId, vehicle_id: vehicleId, distance_km: distance, fuel_amount: fuelAmount, total_collected: summary.total_collected }));
          return send(res, 201, enrichDailyClosure(db.prepare("SELECT * FROM driver_daily_closures WHERE id=?").get(closureId)));
        }
        return send(res, 405, { error: "Método no permitido" });
      }
      if (p[1] === "vehicle_trips") {
        if (req.method === "GET") {
          const date = new URL(req.url, "http://local").searchParams.get("date");
          const rows = db.prepare(`SELECT vt.*,v.name vehicle_name,v.plate vehicle_plate FROM vehicle_trips vt JOIN vehicles v ON v.id=vt.vehicle_id WHERE CAST(COALESCE(vt.deleted,0) AS INTEGER)=0 ${date ? "AND vt.route_date=?" : ""} ORDER BY vt.route_date DESC,vt.id DESC LIMIT 500`).all(...(date ? [date] : []));
          return send(res, 200, rows);
        }
        const id = Number(p[2] || 0);
        const current = id ? db.prepare("SELECT * FROM vehicle_trips WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(id) : null;
        if (req.method === "DELETE") {
          if (!current) return send(res, 404, { error: "Jornada no encontrada" });
          const now = new Date().toISOString();
          db.prepare("UPDATE vehicle_trips SET deleted='1',deleted_at=?,deleted_by=?,updated_at=? WHERE id=?").run(now, actor, now, id);
          return send(res, 200, { ok: true, id });
        }
        const body = await read(req);
        if (req.method === "POST") {
          const vehicleId = Number(body.vehicle_id || 0);
          if (!db.prepare("SELECT id FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(vehicleId)) return send(res, 400, { error: "Selecciona un camión válido" });
          const routeDate = String(body.route_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
          const now = new Date().toISOString();
          const code = String(body.code || `VIA-${routeDate.replaceAll("-", "")}-${String(Date.now()).slice(-5)}`);
          const planned = Math.max(0, Number(body.planned_distance_km || 0));
          const start = body.start_km === undefined || body.start_km === "" ? null : Math.max(0, Number(body.start_km));
          const end = body.end_km === undefined || body.end_km === "" ? null : Math.max(0, Number(body.end_km));
          if (start !== null && end !== null && end < start) return send(res, 400, { error: "Los kilómetros finales no pueden ser menores que los iniciales" });
          const distance = start !== null && end !== null ? end - start : null;
          const created = db.prepare("INSERT INTO vehicle_trips(code,vehicle_id,route_id,route_date,route_code,driver,planned_distance_km,start_km,end_km,distance_km,status,notes,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, vehicleId, Number(body.route_id || 0) || null, routeDate, String(body.route_code || "").trim(), String(body.driver || "").trim(), planned, start, end, distance, String(body.status || "Planificada"), String(body.notes || "").trim(), actor, now, now);
          updateVehicleOdometer(vehicleId, end);
          return send(res, 201, db.prepare("SELECT vt.*,v.name vehicle_name,v.plate vehicle_plate FROM vehicle_trips vt JOIN vehicles v ON v.id=vt.vehicle_id WHERE vt.id=?").get(Number(created.lastInsertRowid)));
        }
        if (!current) return send(res, 404, { error: "Jornada no encontrada" });
        if (req.method === "PUT") {
          const start = body.start_km === undefined || body.start_km === "" ? current.start_km : Math.max(0, Number(body.start_km));
          const end = body.end_km === undefined || body.end_km === "" ? current.end_km : Math.max(0, Number(body.end_km));
          if (start !== null && end !== null && Number(end) < Number(start)) return send(res, 400, { error: "Los kilómetros finales no pueden ser menores que los iniciales" });
          const distance = start !== null && end !== null ? Number(end) - Number(start) : null;
          const now = new Date().toISOString();
          db.prepare("UPDATE vehicle_trips SET start_km=?,end_km=?,distance_km=?,status=COALESCE(?,status),notes=COALESCE(?,notes),updated_at=? WHERE id=?").run(start, end, distance, body.status === undefined ? null : String(body.status), body.notes === undefined ? null : String(body.notes), now, id);
          updateVehicleOdometer(current.vehicle_id, end);
          return send(res, 200, db.prepare("SELECT vt.*,v.name vehicle_name,v.plate vehicle_plate FROM vehicle_trips vt JOIN vehicles v ON v.id=vt.vehicle_id WHERE vt.id=?").get(id));
        }
      }
      if (p[1] === "vehicle_refuels") {
        if (req.method === "GET") return send(res, 200, db.prepare("SELECT vr.*,v.name vehicle_name,v.plate vehicle_plate FROM vehicle_refuels vr JOIN vehicles v ON v.id=vr.vehicle_id WHERE CAST(COALESCE(vr.deleted,0) AS INTEGER)=0 ORDER BY vr.fuel_date DESC,vr.id DESC LIMIT 500").all());
        if (req.method === "DELETE") {
          const id = Number(p[2] || 0);
          const current = db.prepare("SELECT id FROM vehicle_refuels WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(id);
          if (!current) return send(res, 404, { error: "Repostaje no encontrado" });
          const now = new Date().toISOString();
          db.prepare("UPDATE vehicle_refuels SET deleted='1',deleted_at=?,deleted_by=?,updated_at=? WHERE id=?").run(now, actor, now, id);
          recordAudit(actor, "DELETE", `vehicle_refuels/${id}`, "Archivar repostaje");
          return send(res, 200, { ok: true, id });
        }
        const body = await read(req);
        if (req.method === "POST") {
          const vehicleId = Number(body.vehicle_id || 0);
          if (!db.prepare("SELECT id FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(vehicleId)) return send(res, 400, { error: "Selecciona un camión válido" });
          const amount = Math.max(0, Number(body.amount || 0));
          const liters = Math.max(0, Number(body.liters || 0));
          if (!amount && !liters) return send(res, 400, { error: "Indica al menos los litros o el importe del repostaje" });
          const now = new Date().toISOString();
          const created = db.prepare("INSERT INTO vehicle_refuels(vehicle_id,trip_id,fuel_date,station,liters,amount,ticket_reference,odometer_km,notes,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(vehicleId, Number(body.trip_id || 0) || null, String(body.fuel_date || now.slice(0, 10)).slice(0, 10), String(body.station || "").trim(), liters, amount, String(body.ticket_reference || "").trim(), body.odometer_km === undefined || body.odometer_km === "" ? null : Math.max(0, Number(body.odometer_km)), String(body.notes || "").trim(), actor, now, now);
          updateVehicleOdometer(vehicleId, body.odometer_km);
          return send(res, 201, db.prepare("SELECT vr.*,v.name vehicle_name,v.plate vehicle_plate FROM vehicle_refuels vr JOIN vehicles v ON v.id=vr.vehicle_id WHERE vr.id=?").get(Number(created.lastInsertRowid)));
        }
      }
      if (p[1] === "vehicle_maintenance") {
        if (req.method === "GET") return send(res, 200, db.prepare("SELECT vm.*,v.name vehicle_name,v.plate vehicle_plate FROM vehicle_maintenance vm JOIN vehicles v ON v.id=vm.vehicle_id WHERE CAST(COALESCE(vm.deleted,0) AS INTEGER)=0 ORDER BY vm.maintenance_date DESC,vm.id DESC LIMIT 500").all());
        if (req.method === "DELETE") {
          const id = Number(p[2] || 0);
          const current = db.prepare("SELECT id FROM vehicle_maintenance WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(id);
          if (!current) return send(res, 404, { error: "Mantenimiento no encontrado" });
          const now = new Date().toISOString();
          db.prepare("UPDATE vehicle_maintenance SET deleted='1',deleted_at=?,deleted_by=?,updated_at=? WHERE id=?").run(now, actor, now, id);
          recordAudit(actor, "DELETE", `vehicle_maintenance/${id}`, "Archivar mantenimiento");
          return send(res, 200, { ok: true, id });
        }
        const body = await read(req);
        if (req.method === "POST") {
          const vehicleId = Number(body.vehicle_id || 0);
          const vehicle = db.prepare("SELECT * FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(vehicleId);
          if (!vehicle) return send(res, 400, { error: "Selecciona un camión válido" });
          const now = new Date().toISOString();
          const date = String(body.maintenance_date || now).slice(0, 10);
          const km = Math.max(0, Number(body.maintenance_km || vehicle.odometer_km || 0));
          const nextKm = body.next_due_km === undefined || body.next_due_km === "" ? km + Math.max(1, Number(vehicle.maintenance_interval_km || 30000)) : Math.max(0, Number(body.next_due_km));
          const nextDate = String(body.next_due_date || "").slice(0, 10) || addDaysDate(date, vehicle.maintenance_interval_days || 180);
          const created = db.prepare("INSERT INTO vehicle_maintenance(vehicle_id,maintenance_date,maintenance_km,maintenance_type,amount,next_due_km,next_due_date,notes,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(vehicleId, date, km, String(body.maintenance_type || "Mantenimiento general").trim(), Math.max(0, Number(body.amount || 0)), nextKm, nextDate, String(body.notes || "").trim(), "Realizado", actor, now, now);
          db.prepare("UPDATE vehicles SET odometer_km=MAX(COALESCE(odometer_km,0),?),next_maintenance_km=?,next_maintenance_date=?,updated_at=? WHERE id=?").run(km, nextKm, nextDate, now, vehicleId);
          return send(res, 201, db.prepare("SELECT vm.*,v.name vehicle_name,v.plate vehicle_plate FROM vehicle_maintenance vm JOIN vehicles v ON v.id=vm.vehicle_id WHERE vm.id=?").get(Number(created.lastInsertRowid)));
        }
      }
      if (p[1] === "routes" && req.method === "POST" && p[2] === "alternatives") {
        const body = await read(req);
        const origin = { latitude: Number(body.origin_latitude), longitude: Number(body.origin_longitude) };
        const stops = Array.isArray(body.stops) ? body.stops.slice(0, 50) : [];
        if (!Number.isFinite(origin.latitude) || !Number.isFinite(origin.longitude)) return send(res, 400, { error: "La salida no está geolocalizada" });
        if (!stops.length) return send(res, 400, { error: "No hay pedidos preparados para proponer rutas" });
        const missing = stops.filter((stop) => !Number.isFinite(Number(stop?.latitude)) || !Number.isFinite(Number(stop?.longitude)));
        if (missing.length) return send(res, 400, { error: "Hay pedidos sin geolocalizar", missing: missing.map((stop) => ({ shipment_id: stop.shipment_id, client_name: stop.client_name || "Cliente sin nombre" })) });
        try {
          return send(res, 200, { vehicle_count: 2, alternatives: await createRouteAlternatives(stops, origin.latitude, origin.longitude) });
        } catch (error) {
          return send(res, 503, { error: error?.message || "No se han podido proponer las rutas" });
        }
      }
      if (p[1] === "routes" && req.method === "POST" && p[2] === "optimize") {
        const body = await read(req);
        const origin = { latitude: Number(body.origin_latitude), longitude: Number(body.origin_longitude) };
        const stops = Array.isArray(body.stops) ? body.stops.slice(0, 50) : [];
        if (!Number.isFinite(origin.latitude) || !Number.isFinite(origin.longitude)) return send(res, 400, { error: "La salida no está geolocalizada" });
        if (!stops.length) return send(res, 400, { error: "No hay pedidos asignados a este camión" });
        try {
          const orderedStops = await optimizeStopsByRoadTimes(stops, origin.latitude, origin.longitude);
          const estimate = await calculateRoadRouteEstimate(origin, orderedStops);
          return send(res, 200, { shipment_ids: orderedStops.map((stop) => Number(stop.shipment_id)).filter(Boolean), stops: orderedStops, estimate });
        } catch (error) {
          return send(res, 503, { error: error?.message || "No se ha podido optimizar la ruta" });
        }
      }
      if (p[1] === "routes" && req.method === "POST" && p[2] === "estimate") {
        const body = await read(req);
        const origin = { latitude: Number(body.origin_latitude), longitude: Number(body.origin_longitude) };
        const stops = Array.isArray(body.stops) ? body.stops.slice(0, 50) : [];
        if (!Number.isFinite(origin.latitude) || !Number.isFinite(origin.longitude)) return send(res, 400, { error: "La salida no está geolocalizada" });
        try {
          return send(res, 200, await calculateRoadRouteEstimate(origin, stops));
        } catch (error) {
          return send(res, 503, { error: error?.message || "No se ha podido calcular la ruta por carretera" });
        }
      }
      if (p[1] === "routes" && p[2] && p[3] === "position" && req.method === "GET") {
        const route = db.prepare("SELECT id FROM delivery_routes WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(p[2]));
        if (!route) return send(res, 404, { error: "Ruta no encontrada" });
        const position = db.prepare("SELECT * FROM delivery_route_positions WHERE route_id=? ORDER BY id DESC LIMIT 1").get(Number(p[2]));
        return send(res, 200, position || null);
      }
      if (p[1] === "routes" && p[2] && p[3] === "position" && req.method === "POST") {
        const routeId = Number(p[2]);
        const route = db.prepare("SELECT id FROM delivery_routes WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(routeId);
        if (!route) return send(res, 404, { error: "Ruta no encontrada" });
        const body = await read(req);
        const latitude = Number(body.latitude), longitude = Number(body.longitude);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return send(res, 400, { error: "La posición GPS no es válida" });
        const recordedAt = String(body.recorded_at || new Date().toISOString());
        const result = db.prepare("INSERT INTO delivery_route_positions(route_id,latitude,longitude,accuracy_m,speed_mps,heading,recorded_at,created_by) VALUES(?,?,?,?,?,?,?,?)").run(routeId, latitude, longitude, Number.isFinite(Number(body.accuracy_m)) ? Number(body.accuracy_m) : null, Number.isFinite(Number(body.speed_mps)) ? Number(body.speed_mps) : null, Number.isFinite(Number(body.heading)) ? Number(body.heading) : null, recordedAt, actor);
        return send(res, 200, db.prepare("SELECT * FROM delivery_route_positions WHERE id=?").get(Number(result.lastInsertRowid)));
      }
      if (p[1] === "routes" && req.method === "GET") {
        if (p[2]) return send(res, 200, getRouteWithStops(p[2]) || { error: "Ruta no encontrada" });
        const routeDate = new URL(req.url, "http://local").searchParams.get("date");
        const routes = db.prepare(`SELECT * FROM delivery_routes WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 AND EXISTS(SELECT 1 FROM delivery_route_stops active_stop JOIN shipments active_shipment ON active_shipment.id=active_stop.shipment_id AND CAST(COALESCE(active_shipment.deleted,0) AS INTEGER)=0 AND COALESCE(active_shipment.status,'')<>'Cancelado' LEFT JOIN orders active_order ON active_order.id=active_shipment.order_id WHERE active_stop.route_id=delivery_routes.id AND CAST(COALESCE(active_stop.deleted,0) AS INTEGER)=0 AND COALESCE(active_order.status,'')<>'Cancelado') ${routeDate ? "AND route_date=?" : ""} ORDER BY route_date DESC,id DESC LIMIT 100`).all(...(routeDate ? [routeDate] : []));
        return send(res, 200, getRoutesWithStops(routes));
      }
      if (p[1] === "routes" && req.method === "PUT" && p[2] === "board") {
        const body = await read(req);
        const routeDate = String(body.route_date || "").slice(0, 10);
        const columns = Array.isArray(body.columns) ? body.columns : [];
        const draft = body.draft === true;
        const confirmedShipmentIds = new Set((Array.isArray(body.confirmed_shipment_ids) ? body.confirmed_shipment_ids : []).map(Number).filter(Boolean));
        if (!routeDate) return send(res, 400, { error: "Indica la fecha de la carga" });
        const now = new Date().toISOString();
        for (const column of columns) {
          const shipmentIds = Array.from(new Set((Array.isArray(column.shipment_ids) ? column.shipment_ids : []).map(Number).filter(Boolean)));
          if (!shipmentIds.length) continue;
          const shipmentRows = shipmentIds.map((id) => db.prepare("SELECT s.* FROM shipments s LEFT JOIN orders o ON o.id=s.order_id WHERE s.id=? AND CAST(COALESCE(s.deleted,0) AS INTEGER)=0 AND COALESCE(s.status,'')<>'Cancelado' AND COALESCE(o.status,'')<>'Cancelado'").get(id)).filter(Boolean);
          if (shipmentRows.length !== shipmentIds.length) return send(res, 400, { error: "Uno de los pedidos ya no está disponible" });
          if (!draft) {
            const incomplete = shipmentRows.find((shipment) => !shipmentHasCompletePreparedLines(shipment));
            if (incomplete) return send(res, 400, { error: `El pedido ${incomplete.code || incomplete.id} no tiene todas las unidades preparadas` });
            const missing = shipmentRows.map(resolveShipmentStop).filter((stop) => stop.latitude == null || stop.longitude == null);
            if (missing.length) return send(res, 400, { error: "Hay pedidos sin geolocalizar", missing: missing.map((stop) => ({ shipment_id: stop.shipment_id, client_name: stop.client_name, address: stop.address })) });
          }
          const vehicleId = Number(column.vehicle_id || 0) || null;
          if (vehicleId && !db.prepare("SELECT id FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(vehicleId)) return send(res, 400, { error: "Uno de los camiones seleccionados no existe" });
        }
        const assignedOrderIds = [...new Set(columns.flatMap((column) => Array.isArray(column.shipment_ids) ? column.shipment_ids : []).map(Number).filter(Boolean).map((shipmentId) => Number(db.prepare("SELECT order_id FROM shipments WHERE id=?").get(shipmentId)?.order_id || 0)).filter(Boolean))];
        const generatedInvoices = [];
        if (!draft) {
          try { for (const orderId of assignedOrderIds) generatedInvoices.push(ensureOrderInvoice(orderId, actor)); }
          catch (error) { return send(res, 400, { error: error?.message || "No se pudieron generar las facturas de los pedidos cargados" }); }
        }
        const activeRoutes = db.prepare("SELECT id FROM delivery_routes WHERE route_date=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").all(routeDate);
        for (const route of activeRoutes) {
          db.prepare("UPDATE delivery_routes SET deleted='1',deleted_at=?,deleted_by=?,updated_at=? WHERE id=?").run(now, actor, now, Number(route.id));
          db.prepare("UPDATE vehicle_trips SET deleted='1',deleted_at=?,deleted_by=?,updated_at=? WHERE route_id=?").run(now, actor, now, Number(route.id));
        }
        const createdRoutes = [];
        for (const column of columns) {
          const shipmentIds = Array.from(new Set((Array.isArray(column.shipment_ids) ? column.shipment_ids : []).map(Number).filter(Boolean)));
          if (!shipmentIds.length) continue;
          const shipmentRows = shipmentIds.map((id) => db.prepare("SELECT s.* FROM shipments s LEFT JOIN orders o ON o.id=s.order_id WHERE s.id=? AND CAST(COALESCE(s.deleted,0) AS INTEGER)=0 AND COALESCE(s.status,'')<>'Cancelado' AND COALESCE(o.status,'')<>'Cancelado'").get(id)).filter(Boolean);
          if (shipmentRows.length !== shipmentIds.length) return send(res, 400, { error: "Uno de los pedidos ya no está disponible" });
          const stops = shipmentRows.map(resolveShipmentStop);
          const missing = stops.filter((stop) => stop.latitude == null || stop.longitude == null);
          if (missing.length) return send(res, 400, { error: "Hay pedidos sin geolocalizar", missing: missing.map((stop) => ({ shipment_id: stop.shipment_id, client_name: stop.client_name, address: stop.address })) });
          const vehicleId = Number(column.vehicle_id || 0) || null;
          const vehicle = vehicleId ? db.prepare("SELECT id,name,plate FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(vehicleId) : null;
          if (vehicleId && !vehicle) return send(res, 400, { error: "Uno de los camiones seleccionados no existe" });
          const vehicleLabel = String(column.vehicle || vehicle?.plate || vehicle?.name || "").trim();
          const originLat = Number(body.origin_latitude);
          const originLon = Number(body.origin_longitude);
          let previousLat = originLat, previousLon = originLon;
          const orderedStops = stops.map((stop, index) => {
            const distance = Number.isFinite(previousLat) && Number.isFinite(previousLon) ? Number(haversineKm(previousLat, previousLon, stop.latitude, stop.longitude).toFixed(2)) : 0;
            previousLat = stop.latitude;
            previousLon = stop.longitude;
            return { ...stop, position: index + 1, distance_km: distance };
          });
          const routeCode = `RUT-${routeDate.replace(/[^0-9]/g, "")}-${String(Date.now()).slice(-5)}-${createdRoutes.length + 1}`;
          const route = db.prepare("INSERT INTO delivery_routes(code,route_date,driver,vehicle,vehicle_id,status,radius_meters,origin_address,origin_latitude,origin_longitude,notes,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(routeCode, routeDate, String(column.driver || "").trim(), vehicleLabel, vehicleId, draft ? "Borrador" : "Planificada", 150, String(body.origin_address || ""), Number.isFinite(originLat) ? originLat : null, Number.isFinite(originLon) ? originLon : null, draft ? "Asignación guardada automáticamente" : "", actor, now, now);
          for (const stop of orderedStops) db.prepare("INSERT INTO delivery_route_stops(route_id,position,shipment_id,client_id,collection_point_id,client_name,address,city,opening_time,closing_time,latitude,longitude,distance_km,status,load_confirmed,notes,driver_notes,invoice_delivery_method,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(Number(route.lastInsertRowid), stop.position, stop.shipment_id, stop.client_id, stop.collection_point_id, stop.client_name, stop.address, stop.city, stop.opening_time, stop.closing_time, stop.latitude, stop.longitude, stop.distance_km, "Pendiente", draft ? 0 : 1, stop.notes || "", stop.driver_notes || "", stop.invoice_delivery_method || "Pendiente de indicar", now, now);
          if (vehicleId && !draft) db.prepare("INSERT INTO vehicle_trips(code,vehicle_id,route_id,route_date,route_code,driver,planned_distance_km,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(`VIA-${routeDate.replace(/[^0-9]/g, "")}-${String(Date.now()).slice(-5)}-${createdRoutes.length + 1}`, vehicleId, Number(route.lastInsertRowid), routeDate, routeCode, String(column.driver || "").trim(), Number(orderedStops.reduce((total, stop) => total + Number(stop.distance_km || 0), 0).toFixed(1)), "Planificada", actor, now, now);
          createdRoutes.push(getRouteWithStops(Number(route.lastInsertRowid)));
        }
        recordAudit(actor, "PUT", "routes/board", "Guardar tablero de cargas", JSON.stringify({ route_date: routeDate, columns: columns.map((column) => ({ vehicle_id: column.vehicle_id, shipment_ids: column.shipment_ids })) }));
        return send(res, 200, { route_date: routeDate, routes: createdRoutes, draft, invoices: generatedInvoices });
      }
      if (p[1] === "routes" && req.method === "POST" && !p[2]) {
        const body = await read(req);
        const shipmentIds = Array.isArray(body.shipment_ids) ? [...new Set(body.shipment_ids.map(Number).filter(Boolean))] : [];
        if (!String(body.route_date || "").trim()) return send(res, 400, { error: "Indica la fecha de la ruta" });
        if (!shipmentIds.length) return send(res, 400, { error: "Selecciona al menos un envío" });
        const stops = shipmentIds.map((id) => db.prepare("SELECT s.* FROM shipments s LEFT JOIN orders o ON o.id=s.order_id WHERE s.id=? AND CAST(COALESCE(s.deleted,0) AS INTEGER)=0 AND COALESCE(s.status,'')<>'Cancelado' AND COALESCE(o.status,'')<>'Cancelado'").get(id)).filter(Boolean).map(resolveShipmentStop);
        if (stops.length !== shipmentIds.length) return send(res, 400, { error: "No se pueden incluir pedidos cancelados en una ruta" });
        const missing = stops.filter((stop) => stop.latitude == null || stop.longitude == null);
        if (missing.length) return send(res, 400, { error: "Hay envíos sin geolocalizar", missing: missing.map((stop) => ({ shipment_id: stop.shipment_id, client_name: stop.client_name, address: stop.address })) });
        const originLat = body.origin_latitude === undefined ? stops[0].latitude : Number(body.origin_latitude);
        const originLon = body.origin_longitude === undefined ? stops[0].longitude : Number(body.origin_longitude);
        const orderedStops = await optimizeStopsByRoadTimes(stops, originLat, originLon);
        const now = new Date().toISOString();
        const routeCode = `RUT-${String(body.route_date).replace(/[^0-9]/g, "")}-${String(Date.now()).slice(-5)}`;
        const vehicleId = Number(body.vehicle_id || 0) || null;
        const vehicle = vehicleId ? db.prepare("SELECT id,name,plate FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(vehicleId) : null;
        if (body.vehicle_id && !vehicle) return send(res, 400, { error: "El camión seleccionado no existe o está dado de baja" });
        const vehicleLabel = String(body.vehicle || vehicle?.plate || vehicle?.name || "").trim();
        const route = db.prepare("INSERT INTO delivery_routes(code,route_date,driver,vehicle,vehicle_id,status,radius_meters,origin_address,origin_latitude,origin_longitude,notes,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(routeCode, String(body.route_date), String(body.driver || ""), vehicleLabel, vehicleId, "Planificada", Number(body.radius_meters || 150), String(body.origin_address || ""), originLat, originLon, String(body.notes || ""), actor, now, now);
        for (const stop of orderedStops) db.prepare("INSERT INTO delivery_route_stops(route_id,position,shipment_id,client_id,collection_point_id,client_name,address,city,opening_time,closing_time,latitude,longitude,distance_km,status,notes,driver_notes,invoice_delivery_method,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(Number(route.lastInsertRowid), stop.position, stop.shipment_id, stop.client_id, stop.collection_point_id, stop.client_name, stop.address, stop.city, stop.opening_time, stop.closing_time, stop.latitude, stop.longitude, stop.distance_km, "Pendiente", stop.notes || "", stop.driver_notes || "", stop.invoice_delivery_method || "Pendiente de indicar", now, now);
        if (vehicleId) db.prepare("INSERT INTO vehicle_trips(code,vehicle_id,route_id,route_date,route_code,driver,planned_distance_km,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(`VIA-${String(body.route_date).replace(/[^0-9]/g, "")}-${String(Date.now()).slice(-5)}`, vehicleId, Number(route.lastInsertRowid), String(body.route_date), routeCode, String(body.driver || ""), Number(orderedStops.reduce((total, stop) => total + Number(stop.distance_km || 0), 0).toFixed(1)), "Planificada", actor, now, now);
        recordAudit(actor, "POST", `routes/${Number(route.lastInsertRowid)}`, "Planificar ruta", JSON.stringify({ shipment_ids: shipmentIds, radius_meters: Number(body.radius_meters || 150) }));
        return send(res, 201, getRouteWithStops(Number(route.lastInsertRowid)));
      }
      if (p[1] === "routes" && req.method === "PUT" && p[2] && p[3] === "stops" && p[4] === "reorder") {
        const body = await read(req);
        const stopIds = Array.isArray(body.stop_ids) ? body.stop_ids.map(Number).filter((id) => Number.isInteger(id) && id > 0) : [];
        const routeId = Number(p[2]);
        const route = db.prepare("SELECT * FROM delivery_routes WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(routeId);
        if (!route || !stopIds.length) return send(res, 400, { error: "La ruta o el orden de paradas no son válidos" });
        const allowedStops = db.prepare("SELECT id FROM delivery_route_stops WHERE route_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").all(routeId).map((stop) => Number(stop.id));
        if (allowedStops.length !== stopIds.length || allowedStops.some((id) => !stopIds.includes(id))) return send(res, 400, { error: "Las paradas no pertenecen a esta ruta" });
        const now = new Date().toISOString();
        const orderedStops = stopIds.map((stopId) => db.prepare("SELECT * FROM delivery_route_stops WHERE id=? AND route_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(stopId, routeId)).filter(Boolean);
        const validOrigin = Number.isFinite(Number(route.origin_latitude)) && Number.isFinite(Number(route.origin_longitude)) && Number(route.origin_latitude) !== 0 && Number(route.origin_longitude) !== 0;
        const fallbackDistances = [];
        let previous = validOrigin ? { latitude: Number(route.origin_latitude), longitude: Number(route.origin_longitude) } : null;
        for (const stop of orderedStops) {
          const located = Number.isFinite(Number(stop.latitude)) && Number.isFinite(Number(stop.longitude)) && Number(stop.latitude) !== 0 && Number(stop.longitude) !== 0;
          fallbackDistances.push(located && previous ? Number(haversineKm(previous.latitude, previous.longitude, Number(stop.latitude), Number(stop.longitude)).toFixed(2)) : 0);
          if (located) previous = { latitude: Number(stop.latitude), longitude: Number(stop.longitude) };
        }
        let legDistances = fallbackDistances;
        if (validOrigin && orderedStops.some((stop) => Number.isFinite(Number(stop.latitude)) && Number.isFinite(Number(stop.longitude)))) {
          try {
            const estimate = await calculateRoadRouteEstimate({ latitude: Number(route.origin_latitude), longitude: Number(route.origin_longitude) }, orderedStops);
            let locatedIndex = 0;
            legDistances = orderedStops.map((stop, index) => {
              const located = Number.isFinite(Number(stop.latitude)) && Number.isFinite(Number(stop.longitude)) && Number(stop.latitude) !== 0 && Number(stop.longitude) !== 0;
              if (!located) return 0;
              const distance = Number(estimate.leg_distances_km?.[locatedIndex] ?? fallbackDistances[index] ?? 0);
              locatedIndex += 1;
              return distance;
            });
          } catch {}
        }
        orderedStops.forEach((stop, index) => db.prepare("UPDATE delivery_route_stops SET position=?,distance_km=?,updated_at=? WHERE id=? AND route_id=?").run(index + 1, legDistances[index] || 0, now, stop.id, routeId));
        const totalDistance = orderedStops.reduce((total, _stop, index) => total + Number(legDistances[index] || 0), 0);
        db.prepare("UPDATE vehicle_trips SET planned_distance_km=?,updated_at=? WHERE route_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").run(Number(totalDistance.toFixed(1)), now, routeId);
        recordAudit(actor, "PUT", `routes/${routeId}/stops/reorder`, "Reordenar ruta", JSON.stringify({ stop_ids: stopIds, distance_km: Number(totalDistance.toFixed(1)) }));
        return send(res, 200, getRouteWithStops(routeId));
      }
      if (p[1] === "routes" && req.method === "PUT" && p[2] && p[3] === "stops" && p[4]) {
        const body = await read(req);
        const routeId = Number(p[2]), stopId = Number(p[4]);
        const allowed = ["status", "notes"];
        const changes = allowed.filter((key) => body[key] !== undefined);
        if (!changes.length) return send(res, 400, { error: "No hay cambios para guardar" });
        const current = db.prepare("SELECT id FROM delivery_route_stops WHERE id=? AND route_id=?").get(stopId, routeId);
        if (!current) return send(res, 404, { error: "Parada no encontrada en esta ruta" });
        const now = new Date().toISOString();
        db.prepare(`UPDATE delivery_route_stops SET ${changes.map((key) => `${key}=?`).join(",")},updated_at=? WHERE id=? AND route_id=?`).run(...changes.map((key) => body[key]), now, stopId, routeId);
        recordAudit(actor, "PUT", `routes/${routeId}/stops/${stopId}`, "Actualizar parada de reparto", JSON.stringify({ status: body.status, notes: body.notes }));
        return send(res, 200, getRouteWithStops(routeId));
      }
      if (p[1] === "routes" && req.method === "PUT" && p[2]) {
        const body = await read(req);
        if (body.status === "Completada") {
          const pendingStops = db.prepare("SELECT COUNT(*) AS total FROM delivery_route_stops WHERE route_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(status,'Pendiente') NOT IN ('Entregado','Completada','Incidencia')").get(Number(p[2]));
          if (Number(pendingStops?.total || 0) > 0) return send(res, 409, { error: `No se puede cerrar la ruta: quedan ${Number(pendingStops.total)} parada(s) sin resolver. Marca la entrega o registra una incidencia.` });
        }
        if (body.vehicle_id !== undefined) {
          const selectedVehicle = Number(body.vehicle_id || 0) || null;
          const vehicle = selectedVehicle ? db.prepare("SELECT name,plate FROM vehicles WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(selectedVehicle) : null;
          if (selectedVehicle && !vehicle) return send(res, 400, { error: "El camión seleccionado no existe o está dado de baja" });
          body.vehicle_id = selectedVehicle;
          if (vehicle && body.vehicle === undefined) body.vehicle = vehicle.plate || vehicle.name;
        }
        const allowed = ["route_name", "driver", "vehicle", "vehicle_id", "status", "radius_meters", "notes", "origin_address", "origin_latitude", "origin_longitude"];
        const changes = allowed.filter((key) => body[key] !== undefined);
        if (!changes.length) return send(res, 400, { error: "No hay cambios para guardar" });
        db.prepare(`UPDATE delivery_routes SET ${changes.map((key) => `${key}=?`).join(",")},updated_at=? WHERE id=?`).run(...changes.map((key) => body[key]), new Date().toISOString(), Number(p[2]));
        return send(res, 200, getRouteWithStops(p[2]));
      }
      if (p[1] === "delivery_history" && req.method === "GET") {
        const params = new URL(req.url, "http://local").searchParams;
        const conditions = ["CAST(COALESCE(dr.deleted,0) AS INTEGER)=0"];
        const args = [];
        if (params.get("date")) { conditions.push("dr.route_date=?"); args.push(String(params.get("date")).slice(0, 10)); }
        if (params.get("vehicle_id")) { conditions.push("dr.vehicle_id=?"); args.push(Number(params.get("vehicle_id"))); }
        const limit = Math.min(200, Math.max(1, Number(params.get("limit") || 100)));
        const rows = db.prepare(`SELECT dr.*,v.name vehicle_name,v.plate vehicle_plate,
          (SELECT COUNT(*) FROM delivery_route_stops drs WHERE drs.route_id=dr.id AND CAST(COALESCE(drs.deleted,0) AS INTEGER)=0) delivery_count,
          (SELECT COUNT(*) FROM delivery_route_stops drs WHERE drs.route_id=dr.id AND CAST(COALESCE(drs.deleted,0) AS INTEGER)=0 AND drs.status IN ('Entregado','Completada')) delivered_count,
          (SELECT COUNT(*) FROM delivery_route_stops drs WHERE drs.route_id=dr.id AND CAST(COALESCE(drs.deleted,0) AS INTEGER)=0 AND drs.status='Incidencia') incident_count,
          (SELECT ddc.status FROM driver_daily_closures ddc WHERE ddc.route_id=dr.id AND CAST(COALESCE(ddc.deleted,0) AS INTEGER)=0 ORDER BY ddc.id DESC LIMIT 1) closure_status
          FROM delivery_routes dr LEFT JOIN vehicles v ON v.id=dr.vehicle_id
          WHERE ${conditions.join(" AND ")} ORDER BY dr.route_date DESC,dr.id DESC LIMIT ${limit}`).all(...args);
        return send(res, 200, rows);
      }
      if (p[1] === "routes" && req.method === "DELETE" && p[2]) {
        const now = new Date().toISOString();
        db.prepare("UPDATE delivery_routes SET deleted='1',deleted_at=?,deleted_by=?,updated_at=? WHERE id=?").run(now, actor, now, Number(p[2]));
        db.prepare("UPDATE vehicle_trips SET deleted='1',deleted_at=?,deleted_by=?,updated_at=? WHERE route_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").run(now, actor, now, Number(p[2]));
        db.prepare("DELETE FROM delivery_route_positions WHERE route_id=?").run(Number(p[2]));
        return send(res, 200, { ok: true, id: Number(p[2]) });
      }
      if (p[1] === "login" && req.method === "POST") {
        const d = await read(req),
          u = db
            .prepare(
              "SELECT id,username,role,must_change,permissions FROM users WHERE username=? AND password=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0",
            )
            .get(d.username, d.password);
        return u
          ? send(res, 200, { ok: true, user: u })
          : send(res, 401, { error: "Usuario o contraseña incorrectos" });
      }
      if (p[1] === "public_login" && req.method === "POST") {
        const d = await read(req);
        const kind = ["cliente", "proveedor"].includes(String(d.kind)) ? String(d.kind) : "cliente";
        const email = String(d.email || "").trim().toLowerCase();
        const password = String(d.password || "");
        if (!email || !password) return send(res, 400, { error: "El email y la contraseña son obligatorios" });
        const loginKey = portalLoginKey(req, email);
        if (portalLoginBlocked(loginKey)) return send(res, 429, { error: "Demasiados intentos. Espera unos minutos antes de volver a intentarlo." });
        const table = kind === "proveedor" ? "suppliers" : "clients";
        const account = db.prepare(`SELECT id,name,email,portal_password_hash,portal_access_enabled,active FROM ${table} WHERE LOWER(TRIM(COALESCE(email,'')))=? AND CAST(COALESCE(active,1) AS INTEGER)=1 AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1`).get(email);
        const passwordHash = createHash("sha256").update(password).digest("hex");
        if (!account?.id || !account.portal_password_hash || account.portal_password_hash !== passwordHash || Number(account.portal_access_enabled || 0) !== 1) {
          const registration = db.prepare("SELECT id,status,company_name,email,portal_password_hash,rejection_reason FROM web_registrations WHERE kind=? AND LOWER(TRIM(COALESCE(email,'')))=? ORDER BY id DESC LIMIT 1").get(kind, email);
          const registrationPasswordMatches = registration?.portal_password_hash && registration.portal_password_hash === passwordHash;
          recordPortalLoginFailure(loginKey);
          if (registrationPasswordMatches && registration.status === "Pendiente de validar") {
            return send(res, 403, { error: "Tu cuenta está pendiente de validación por nuestro equipo. Podrás volver a entrar cuando esté activa.", code: "ACCOUNT_PENDING", status: registration.status, registration_id: Number(registration.id) });
          }
          if (registrationPasswordMatches && registration.status === "Rechazada") {
            return send(res, 403, { error: registration.rejection_reason ? `La solicitud no ha sido aprobada: ${registration.rejection_reason}` : "La solicitud de tu cuenta no ha sido aprobada. Contacta con nuestro equipo comercial.", code: "ACCOUNT_REJECTED", status: registration.status, registration_id: Number(registration.id) });
          }
          return send(res, 401, { error: "No encontramos una cuenta activa con esos datos. Si acabas de registrarte, espera a que validemos tu solicitud." });
        }
        portalLoginAttempts.delete(loginKey);
        return send(res, 200, { ok: true, portal: { kind, id: Number(account.id), name: account.name, email: account.email, token: createPortalSessionToken(kind, account.id) } });
      }
      if (p[1] === "public_portal" && p[2] === "password" && req.method === "POST") {
        const authorization = String(req.headers.authorization || "");
        const session = verifyPortalSessionToken(authorization.replace(/^Bearer\s+/i, ""));
        if (!session || !["cliente", "proveedor"].includes(session.kind)) return send(res, 401, { error: "La sesión del portal ha caducado. Inicia sesión de nuevo." });
        const body = await read(req);
        const currentPassword = String(body.current_password || "");
        const newPassword = String(body.new_password || "");
        if (newPassword.length < 8) return send(res, 400, { error: "La nueva contraseña debe tener al menos 8 caracteres." });
        if (!currentPassword || currentPassword === newPassword) return send(res, 400, { error: "Indica la contraseña actual y una contraseña nueva diferente." });
        const table = session.kind === "proveedor" ? "suppliers" : "clients";
        const account = db.prepare(`SELECT id,portal_password_hash FROM ${table} WHERE id=? AND CAST(COALESCE(active,1) AS INTEGER)=1 AND CAST(COALESCE(deleted,0) AS INTEGER)=0`).get(session.id);
        const currentHash = createHash("sha256").update(currentPassword).digest("hex");
        if (!account?.id || account.portal_password_hash !== currentHash) return send(res, 401, { error: "La contraseña actual no es correcta." });
        const nextHash = createHash("sha256").update(newPassword).digest("hex");
        db.prepare(`UPDATE ${table} SET portal_password_hash=?,updated_at=? WHERE id=?`).run(nextHash, new Date().toISOString(), session.id);
        return send(res, 200, { ok: true, message: "Contraseña actualizada correctamente." });
      }
      if (p[1] === "public_portal" && req.method === "GET") {
        const authorization = String(req.headers.authorization || "");
        const session = verifyPortalSessionToken(authorization.replace(/^Bearer\s+/i, ""));
        if (!session || session.kind !== "cliente") return send(res, 401, { error: "La sesión del portal ha caducado. Inicia sesión de nuevo." });
        const client = db.prepare("SELECT id,name,email,phone,address,city,opening_time,closing_time FROM clients WHERE id=? AND CAST(COALESCE(active,1) AS INTEGER)=1 AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(session.id);
        if (!client) return send(res, 404, { error: "Cliente no encontrado o desactivado" });
        const orders = db.prepare("SELECT id,code,status,amount,created_at,updated_at,delivery_date,preparation_date,shipping_date,address,urgent FROM orders WHERE client_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 50").all(session.id);
        const shipments = db.prepare("SELECT id,code,order_id,status,expected_delivery_at,address,packages,delivered_at,delivery_signature_status,delivery_recipient_name,delivery_signature_at,public_tracking_token FROM shipments WHERE client_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 50").all(session.id).map(attachShipmentTrackingToken);
        const paymentColumns = ["id", "invoice_id", "amount", "payment_date", "method", "reference", "notes", "status"].filter((column) => hasColumn("payments", column));
        const payments = paymentColumns.length > 1
          ? db.prepare(`SELECT ${paymentColumns.join(",")} FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE client_id=?) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(status,'Aplicado')<>'Anulado' AND voided_at IS NULL ORDER BY payment_date DESC,id DESC LIMIT 100`).all(session.id)
          : [];
        const paidByInvoice = new Map();
        for (const payment of payments) paidByInvoice.set(Number(payment.invoice_id), Number(paidByInvoice.get(Number(payment.invoice_id)) || 0) + Number(payment.amount || 0));
        const invoices = db.prepare("SELECT i.id,i.code,i.order_id,i.amount,i.status,i.issue_date,i.due_date,i.pdf_url,i.pdf_status,i.pdf_generated_at,i.share_token FROM invoices i WHERE i.client_id=? AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0 ORDER BY i.id DESC LIMIT 50").all(session.id).map((row) => {
          const paidAmount = Number(paidByInvoice.get(Number(row.id)) || 0);
          return { ...row, paid_amount: paidAmount, outstanding_amount: Math.max(0, Number(row.amount || 0) - paidAmount), share_url: row.share_token ? invoiceShareUrl(req, row.share_token) : null };
        });
        const deliveryNotes = db.prepare("SELECT id,code,order_id,status,created_at,updated_at,pdf_url,pdf_status,pdf_generated_at,share_token FROM delivery_notes WHERE client_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 50").all(session.id).map((row) => {
          const shipment = shipments.find((item) => Number(item.order_id) === Number(row.order_id));
          return { ...row, delivery_signature_status: shipment?.delivery_signature_status || null, delivery_recipient_name: shipment?.delivery_recipient_name || null, delivery_signature_at: shipment?.delivery_signature_at || null, signed: shipment?.delivery_signature_status === "Firmado", share_url: row.share_token ? documentShareUrl(req, "delivery", row.share_token) : null };
        });
        for (const order of orders) order.lines = db.prepare("SELECT ol.product_id,ol.quantity,ol.quantity_requested,ol.quantity_unit,ol.units_factor,ol.unit_price,ol.amount,p.name product_name,p.sku FROM order_lines ol LEFT JOIN products p ON p.id=ol.product_id WHERE ol.order_id=? ORDER BY ol.id").all(Number(order.id));
        return send(res, 200, {
          profile: client,
          orders,
          shipments,
          invoices,
          delivery_notes: deliveryNotes,
          payments,
          summary: {
            orders: orders.length,
            in_progress: orders.filter((row) => !["Entregado", "Cancelado", "Facturado", "Facturado y cobrado"].includes(String(row.status || ""))).length,
            shipments: shipments.filter((row) => !["Entregado", "Cancelado"].includes(String(row.status || ""))).length,
            pending_invoices: invoices.filter((row) => !["Cobrada", "Pagada", "Anulada"].includes(String(row.status || ""))).length,
          },
        });
      }
      const t = p[1];
      if (p[0] !== "api")
        return send(res, 404, { error: "Recurso no encontrado" });
      if (t === "order_lines" && p[2] === "bulk-validate" && req.method === "POST") {
        const body = await read(req);
        const incoming = Array.isArray(body.lines) ? body.lines : [];
        const uniqueLines = Array.from(new Map(incoming.map((line) => [Number(line?.id), line])).values());
        const lineIds = uniqueLines.map((line) => Number(line?.id)).filter((id) => Number.isInteger(id) && id > 0);
        if (!lineIds.length) return send(res, 400, { error: "No hay líneas para validar" });
        if (lineIds.length > 1000) return send(res, 400, { error: "No se pueden validar más de 1.000 líneas en una sola operación" });
        const marks = lineIds.map(() => "?").join(",");
        const currentLines = db.prepare(`SELECT * FROM order_lines WHERE id IN (${marks})`).all(...lineIds);
        const currentById = new Map(currentLines.map((line) => [Number(line.id), line]));
        if (currentLines.length !== lineIds.length) return send(res, 400, { error: "Una de las líneas ya no está disponible" });
        const now = new Date().toISOString();
        const preparedById = new Map();
        for (const input of uniqueLines) {
          const id = Number(input?.id);
          const current = currentById.get(id);
          if (!current) return send(res, 400, { error: `No se encontró la línea ${id}` });
          const requested = Number(input.prepared_quantity ?? current.quantity_requested ?? current.quantity ?? 0);
          if (!Number.isFinite(requested) || requested < 0 || requested > Number(current.quantity || requested) + 0.0001) {
            return send(res, 400, { error: `La cantidad preparada de la línea ${id} no es válida` });
          }
          const scannedCode = String(input.barcode_scanned_code || "").trim() || null;
          preparedById.set(id, {
            ...current,
            prepared: 1,
            prepared_quantity: requested,
            preparation_status: "Preparado",
            barcode_scanned_code: scannedCode,
            barcode_scan_status: String(input.barcode_scan_status || "pending"),
            barcode_scanned_at: scannedCode ? String(input.barcode_scanned_at || now) : null,
            barcode_scanned_by: scannedCode ? String(input.barcode_scanned_by || actor) : null,
            updated_at: now,
          });
        }
        const orderIds = Array.from(new Set(currentLines.map((line) => Number(line.order_id)).filter(Boolean)));
        const orderMarks = orderIds.map(() => "?").join(",");
        const allOrderLines = orderIds.length
          ? db.prepare(`SELECT id,order_id,quantity,quantity_requested,prepared,prepared_quantity,preparation_status FROM order_lines WHERE order_id IN (${orderMarks})`).all(...orderIds)
          : [];
        const orderLinesByOrder = new Map();
        for (const line of allOrderLines) {
          const list = orderLinesByOrder.get(Number(line.order_id)) || [];
          list.push(preparedById.get(Number(line.id)) || line);
          orderLinesByOrder.set(Number(line.order_id), list);
        }
        const shipments = orderIds.length
          ? db.prepare(`SELECT id,order_id FROM shipments WHERE order_id IN (${orderMarks}) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC`).all(...orderIds)
          : [];
        const shipmentByOrder = new Map();
        for (const shipment of shipments) if (!shipmentByOrder.has(Number(shipment.order_id))) shipmentByOrder.set(Number(shipment.order_id), shipment);
        const statements = [];
        for (const line of preparedById.values()) {
          statements.push({
            sql: "UPDATE order_lines SET prepared=?,prepared_quantity=?,preparation_status=?,barcode_scanned_code=?,barcode_scan_status=?,barcode_scanned_at=?,barcode_scanned_by=?,updated_at=? WHERE id=?",
            args: [line.prepared, line.prepared_quantity, line.preparation_status, line.barcode_scanned_code, line.barcode_scan_status, line.barcode_scanned_at, line.barcode_scanned_by, now, line.id],
          });
        }
        const updatedShipments = [];
        for (const orderId of orderIds) {
          const lines = orderLinesByOrder.get(orderId) || [];
          const hasIncident = lines.some((line) => String(line.preparation_status || "") === "Incidencia");
          const allReady = lines.length > 0 && lines.every((line) => {
            const requested = Number(line.quantity_requested ?? line.quantity ?? 0);
            const prepared = Number(line.prepared_quantity || 0);
            return String(line.preparation_status || "") === "Incidencia" || (Number(line.prepared || 0) === 1 && String(line.preparation_status || "") === "Preparado" && prepared >= requested && requested > 0);
          });
          const shipment = shipmentByOrder.get(orderId);
          if (!shipment) continue;
          const status = hasIncident ? "Preparado con incidencia" : allReady ? "Preparado" : "Preparando";
          updatedShipments.push({ ...shipment, status, prepared_by: actor, preparation_closed_at: null, preparation_closed_by: null, updated_at: now });
          statements.push({ sql: "UPDATE shipments SET status=?,prepared_by=?,preparation_closed_at=NULL,preparation_closed_by=NULL,updated_at=? WHERE id=?", args: [status, actor, now, shipment.id] });
        }
        statements.push({ sql: "INSERT INTO audit_logs(actor,method,resource,action,details,created_at) VALUES(?,?,?,?,?,?)", args: [actor, "POST", "order_lines/bulk-validate", "Validación masiva de preparación", JSON.stringify({ line_ids: lineIds, order_ids: orderIds }), now] });
        try {
          writeBatch(statements);
        } catch (error) {
          return send(res, 500, { error: error?.message || "No se pudieron validar las líneas" });
        }
        invalidateRelatedReadCaches("order_lines");
        invalidateReadCache("shipments");
        return send(res, 200, { ok: true, validated_count: preparedById.size, lines: [...preparedById.values()], shipments: updatedShipments });
      }
      if (t === "order_lines" && p[2] === "bulk-incident" && req.method === "POST") {
        const body = await read(req);
        const incoming = Array.isArray(body.lines) ? body.lines : [];
        const lineIds = Array.from(new Set(incoming.map((line) => Number(line?.id)).filter((id) => Number.isInteger(id) && id > 0)));
        if (!lineIds.length) return send(res, 400, { error: "No hay líneas para registrar como incidencia" });
        if (lineIds.length > 1000) return send(res, 400, { error: "No se pueden registrar más de 1.000 incidencias en una sola operación" });
        const marks = lineIds.map(() => "?").join(",");
        const currentLines = db.prepare(`SELECT * FROM order_lines WHERE id IN (${marks})`).all(...lineIds);
        if (currentLines.length !== lineIds.length) return send(res, 400, { error: "Una de las líneas ya no está disponible" });
        const now = new Date().toISOString();
        const statements = lineIds.map((id) => ({ sql: "UPDATE order_lines SET prepared=0,preparation_status='Incidencia',updated_at=? WHERE id=?", args: [now, id] }));
        statements.push({ sql: "INSERT INTO audit_logs(actor,method,resource,action,details,created_at) VALUES(?,?,?,?,?,?)", args: [actor, "POST", "order_lines/bulk-incident", "Incidencia masiva de preparación", JSON.stringify({ line_ids: lineIds }), now] });
        try {
          writeBatch(statements);
        } catch (error) {
          return send(res, 500, { error: error?.message || "No se pudieron registrar las incidencias" });
        }
        invalidateRelatedReadCaches("order_lines");
        return send(res, 200, { ok: true, incident_count: currentLines.length, lines: currentLines.map((line) => ({ ...line, prepared: 0, preparation_status: "Incidencia", updated_at: now })) });
      }
      if (t === "shipments" && p[2] === "bulk-close-preparation" && req.method === "POST") {
        const body = await read(req);
        const incoming = Array.isArray(body.shipments) ? body.shipments : [];
        const uniqueShipments = Array.from(new Map(incoming.map((shipment) => [Number(shipment?.id), shipment])).values());
        const shipmentIds = uniqueShipments.map((shipment) => Number(shipment?.id)).filter((id) => Number.isInteger(id) && id > 0);
        if (!shipmentIds.length) return send(res, 400, { error: "No hay pedidos preparados para mandar a cargar" });
        if (shipmentIds.length > 500) return send(res, 400, { error: "No se pueden cerrar más de 500 pedidos en una sola operación" });
        const marks = shipmentIds.map(() => "?").join(",");
        const currentShipments = db.prepare(`SELECT id,order_id FROM shipments WHERE id IN (${marks}) AND CAST(COALESCE(deleted,0) AS INTEGER)=0`).all(...shipmentIds);
        if (currentShipments.length !== shipmentIds.length) return send(res, 400, { error: "Uno de los pedidos preparados ya no está disponible" });
        const currentById = new Map(currentShipments.map((shipment) => [Number(shipment.id), shipment]));
        const now = new Date().toISOString();
        const statements = [];
        const updatedShipments = [];
        for (const input of uniqueShipments) {
          const id = Number(input?.id);
          const current = currentById.get(id);
          if (!current) return send(res, 400, { error: `No se encontró la nota de carga ${id}` });
          const status = String(input.status || "Preparado");
          if (!["Preparado", "Preparado con incidencia"].includes(status)) return send(res, 400, { error: "El estado de carga no es válido" });
          statements.push({ sql: "UPDATE shipments SET status=?,prepared_at=?,prepared_by=?,preparation_closed_at=?,preparation_closed_by=?,updated_at=? WHERE id=?", args: [status, now, actor, now, actor, now, id] });
          updatedShipments.push({ ...current, status, prepared_at: now, prepared_by: actor, preparation_closed_at: now, preparation_closed_by: actor, updated_at: now });
        }
        statements.push({ sql: "INSERT INTO audit_logs(actor,method,resource,action,details,created_at) VALUES(?,?,?,?,?,?)", args: [actor, "POST", "shipments/bulk-close-preparation", "Mandar pedidos a carga", JSON.stringify({ shipment_ids: shipmentIds }), now] });
        try {
          writeBatch(statements);
        } catch (error) {
          return send(res, 500, { error: error?.message || "No se pudieron mandar todos los pedidos a cargar" });
        }
        invalidateRelatedReadCaches("shipments");
        return send(res, 200, { ok: true, closed_count: updatedShipments.length, shipments: updatedShipments });
      }
      if (t === "shipments" && p[2] && p[3] === "preparation-status" && req.method === "POST") {
        const shipmentId = Number(p[2]);
        const body = await read(req);
        const status = String(body.status || "").trim();
        if (!["Pendiente", "Preparando", "Preparado"].includes(status)) {
          return send(res, 400, { error: "Elige Pendiente de preparar, Preparando o Preparado." });
        }
        const shipment = db.prepare(`SELECT s.*,o.status order_status FROM shipments s LEFT JOIN orders o ON o.id=s.order_id WHERE s.id=? AND CAST(COALESCE(s.deleted,0) AS INTEGER)=0`).get(shipmentId);
        if (!shipment) return send(res, 404, { error: "No se encontró el pedido de preparación." });
        if (["Enviado", "En reparto", "Entregado", "Cancelado"].includes(String(shipment.status || "")) || ["Enviado", "En reparto", "Entregado", "Cancelado"].includes(String(shipment.order_status || ""))) {
          return send(res, 409, { error: "Este pedido ya salió de preparación y no se puede cambiar desde este tablero." });
        }
        const now = new Date().toISOString();
        const prepared = status === "Preparado";
        db.prepare("UPDATE shipments SET status=?,prepared_at=?,prepared_by=?,preparation_closed_at=?,preparation_closed_by=?,updated_at=? WHERE id=?")
          .run(status, prepared ? (shipment.prepared_at || now) : null, status === "Pendiente" ? null : actor, prepared ? now : null, prepared ? actor : null, now, shipmentId);
        const updated = db.prepare("SELECT * FROM shipments WHERE id=?").get(shipmentId);
        recordAudit(actor, "POST", `shipments/${shipmentId}/preparation-status`, "Cambiar estado de preparación", JSON.stringify({ from: shipment.status || "Pendiente", to: status, order_id: shipment.order_id || null }));
        invalidateRelatedReadCaches("shipments");
        return send(res, 200, updated);
      }
      if (t === "public_promotions" && req.method === "GET") {
        const now = new Date().toISOString();
        const promotions = db.prepare("SELECT * FROM web_promotions WHERE status='Publicada' AND CAST(COALESCE(deleted,0) AS INTEGER)=0 AND start_at<=? AND end_at>=? ORDER BY CASE promotion_type WHEN 'flash' THEN 1 WHEN 'week' THEN 2 WHEN 'month' THEN 3 ELSE 4 END,id DESC").all(now, now);
        const result = promotions.map((promotion) => {
          let productIds = [];
          try { productIds = JSON.parse(String(promotion.product_ids || "[]")); } catch {}
          productIds = Array.from(new Set((Array.isArray(productIds) ? productIds : []).map(Number).filter(Number.isInteger)));
          const products = productIds.length
            ? db.prepare(`SELECT id,name,family,category,subfamily,brand,format,sku,description,photo_url,photo_thumbnail_url,photo_web_url FROM products WHERE id IN (${productIds.map(() => "?").join(",")}) AND CAST(COALESCE(active,1) AS INTEGER)=1 AND LOWER(COALESCE(product_status,'Activo')) NOT IN ('inactivo','baja','descatalogado')`).all(...productIds)
            : [];
          return { ...promotion, product_ids: productIds, products };
        });
        return send(res, 200, result);
      }
      if (t === "web_promotions" && p[2] && p[3] === "publish" && req.method === "POST") {
        const id = Number(p[2]);
        const promotion = db.prepare("SELECT * FROM web_promotions WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(id);
        if (!promotion) return send(res, 404, { error: "Promoción no encontrada" });
        let productIds = [];
        try { productIds = JSON.parse(String(promotion.product_ids || "[]")); } catch {}
        productIds = Array.from(new Set((Array.isArray(productIds) ? productIds : []).map(Number).filter(Number.isInteger)));
        if (!productIds.length) return send(res, 400, { error: "Selecciona al menos un producto antes de publicar" });
        if (!promotion.start_at || !promotion.end_at || promotion.end_at < promotion.start_at) return send(res, 400, { error: "Revisa las fechas de inicio y fin" });
        const now = new Date().toISOString();
        db.prepare("UPDATE web_promotions SET status='Pausada',paused_at=?,paused_by=?,updated_at=? WHERE promotion_type=? AND id<>? AND status='Publicada' AND CAST(COALESCE(deleted,0) AS INTEGER)=0").run(now, actor, now, promotion.promotion_type, id);
        db.prepare("UPDATE web_promotions SET status='Publicada',published_at=?,published_by=?,paused_at=NULL,paused_by=NULL,updated_at=? WHERE id=?").run(now, actor, now, id);
        db.prepare("INSERT INTO notes(title,content,priority,module,record_id,important,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run(`Promoción publicada · ${promotion.title}`, `La promoción ${promotion.code} ya está visible en la web con ${productIds.length} referencias.`, "Normal", "Web", id, 0, actor, now, now);
        recordAudit(actor, "POST", `web_promotions/${id}/publish`, "Publicar promoción web", JSON.stringify({ id, code: promotion.code, product_ids: productIds }));
        invalidateRelatedReadCaches("web_promotions");
        return send(res, 200, { ok: true, id, status: "Publicada", published_at: now });
      }
      if (t === "web_promotions" && p[2] && p[3] === "pause" && req.method === "POST") {
        const id = Number(p[2]);
        const promotion = db.prepare("SELECT id,code,title FROM web_promotions WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(id);
        if (!promotion) return send(res, 404, { error: "Promoción no encontrada" });
        const now = new Date().toISOString();
        db.prepare("UPDATE web_promotions SET status='Pausada',paused_at=?,paused_by=?,updated_at=? WHERE id=?").run(now, actor, now, id);
        recordAudit(actor, "POST", `web_promotions/${id}/pause`, "Pausar promoción web", JSON.stringify({ id, code: promotion.code }));
        invalidateRelatedReadCaches("web_promotions");
        return send(res, 200, { ok: true, id, status: "Pausada", paused_at: now });
      }
      if (t === "quotes" && req.method === "POST" && (p.includes("convert-order") || String(req.url || "").includes("/convert-order"))) {
        const actionIndex = p.indexOf("convert-order");
        const pathId = actionIndex >= 0 ? (p[actionIndex + 1] || p[actionIndex - 1]) : String(req.url || "").match(/convert-order\/?(\d+)/)?.[1];
        const quoteId = Number(pathId);
        const quote = db.prepare("SELECT * FROM quotes WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(quoteId);
        if (!quote) return send(res, 404, { error: "Presupuesto no encontrado" });
        if (quote.converted_order_id) {
          const existing = db.prepare("SELECT id,code FROM orders WHERE id=?").get(Number(quote.converted_order_id));
          return send(res, 409, { error: `El presupuesto ya se convirtió en ${existing?.code || `pedido #${quote.converted_order_id}`}`, order: existing || null });
        }
        if (["Cancelado", "Rechazado"].includes(String(quote.status || ""))) return send(res, 400, { error: "No se puede convertir un presupuesto cancelado o rechazado" });
        const client = quote.client_id ? db.prepare("SELECT * FROM clients WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(quote.client_id)) : null;
        if (!client) return send(res, 400, { error: "El presupuesto debe tener un cliente válido antes de convertirse en pedido" });
        const quoteLines = db.prepare("SELECT * FROM quote_lines WHERE quote_id=? ORDER BY id").all(quoteId);
        const lines = quoteLines.length ? quoteLines : (quote.product_id && Number(quote.quantity || 0) > 0 ? [quote] : []);
        if (!lines.length) return send(res, 400, { error: "El presupuesto debe tener al menos una línea de producto" });
        const now = new Date().toISOString();
        const normalizedLines = [];
        for (const line of lines) {
          const productId = Number(line.product_id);
          const quantity = Number(line.quantity || 0);
          if (!productId || !Number.isFinite(quantity) || quantity <= 0) return send(res, 400, { error: "Una de las líneas del presupuesto no tiene producto o cantidad válida" });
          const product = db.prepare("SELECT id,name,stock,COALESCE(stock_reserved,0) stock_reserved FROM products WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(productId);
          if (!product) return send(res, 400, { error: "Uno de los productos del presupuesto ya no está disponible" });
          normalizedLines.push({ productId, quantity, quantityRequested: Number(line.quantity_requested || line.quantity || 0), quantityUnit: String(line.quantity_unit || "unidad"), unitsFactor: Number(line.units_factor || 1), unitPrice: Number(line.unit_price || 0), discount: Number(line.discount || 0), vat: Number(line.vat || 21), amount: Number(line.amount || quantity * Number(line.unit_price || 0)) });
        }
        const amount = Number(quote.amount || normalizedLines.reduce((sum, line) => sum + line.amount, 0));
        const firstLine = normalizedLines[0];
        const stockShortages = normalizedLines.filter((line) => {
          const product = db.prepare("SELECT stock,COALESCE(stock_reserved,0) stock_reserved FROM products WHERE id=?").get(line.productId);
          return Number(product?.stock || 0) - Number(product?.stock_reserved || 0) < line.quantity;
        }).map((line) => line.productId);
        const code = `PED-${new Date().getFullYear()}-${String(Date.now()).slice(-8)}`;
        if (!remoteMode) db.exec("BEGIN");
        try {
          const created = db.prepare("INSERT INTO orders(code,client_id,product_id,quantity,amount,status,address,delivery_city,created_by,created_at,updated_at,stock_alert,notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, Number(client.id), firstLine.productId, firstLine.quantity, amount, "Pendiente", client.address || "", client.city || "", actor, now, now, stockShortages.length ? 1 : 0, `Pedido creado desde el presupuesto ${quote.code}.`);
          const orderId = Number(created.lastInsertRowid);
          const insertLine = db.prepare("INSERT INTO order_lines(order_id,product_id,product_name_snapshot,quantity,quantity_requested,quantity_unit,units_factor,unit_price,discount,vat,amount,prepared,prepared_quantity,preparation_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
          for (const line of normalizedLines) {
            const productName = db.prepare("SELECT name FROM products WHERE id=?").get(line.productId)?.name || null;
            insertLine.run(orderId, line.productId, productName, line.quantity, line.quantityRequested, line.quantityUnit, line.unitsFactor, line.unitPrice, line.discount, line.vat, line.amount, 0, 0, "Pendiente", now, now);
            db.prepare("UPDATE products SET stock_reserved=COALESCE(stock_reserved,0)+? WHERE id=?").run(line.quantity, line.productId);
          }
          const deliveryNote = ensureOrderDeliveryNote(orderId);
          const deliveryNoteId = Number(deliveryNote?.id || 0);
          const deliveryCode = deliveryNote?.code || "";
          const shipmentCode = `ENV-${new Date().getFullYear()}-${String(Date.now()).slice(-7)}`;
          db.prepare("INSERT INTO shipments(code,order_id,client_id,client_name_snapshot,status,preparation_date,expected_delivery_at,address,packages,incidents,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(shipmentCode, orderId, Number(client.id), client.name, "Preparando", null, null, client.address || "", 1, "", `Preparación creada desde el presupuesto ${quote.code}.`, now, now);
          db.prepare("UPDATE quotes SET status='Convertido',converted_order_id=?,updated_at=? WHERE id=?").run(orderId, now, quoteId);
          recordAudit(actor, "POST", `quotes/${quoteId}/convert-order`, "Conversión a pedido", JSON.stringify({ quote_id: quoteId, quote_code: quote.code, order_id: orderId, order_code: code, lines: normalizedLines.length }));
          if (!remoteMode) db.exec("COMMIT");
          invalidateRelatedReadCaches("quotes");
          invalidateRelatedReadCaches("orders");
          invalidateReadCache("order_lines");
          invalidateReadCache("delivery_note_lines");
          invalidateReadCache("delivery_notes");
          invalidateReadCache("shipments");
          invalidateReadCache("products");
          markCommercialDocumentPdfStale("quote", quoteId);
          let orderPdf = null;
          try { orderPdf = await ensureCommercialDocumentPdf("order", orderId, actor); } catch (error) { orderPdf = { pdf_status: "Pendiente · PDF no generado", pdf_error: error?.message || "No se pudo generar el PDF" }; }
          let deliveryPdf = null;
          try { deliveryPdf = await ensureCommercialDocumentPdf("delivery", deliveryNoteId, actor); } catch (error) { deliveryPdf = { pdf_status: "Pendiente · PDF no generado", pdf_error: error?.message || "No se pudo generar el PDF del albarán" }; }
          return send(res, 201, { id: orderId, code, client_id: Number(client.id), amount, status: "Pendiente", source_quote_id: quoteId, source_quote_code: quote.code, delivery_note_id: deliveryNoteId, delivery_note_code: deliveryCode, delivery_note_pdf_status: deliveryPdf.pdf_status || null, stock_alerts: stockShortages, pdf_status: orderPdf.pdf_status, pdf_generated_at: orderPdf.pdf_generated_at || null, share_url: orderPdf.share_token ? documentShareUrl(req, "order", orderPdf.share_token) : null, pdf_error: orderPdf.pdf_error || null });
        } catch (error) {
          if (!remoteMode) { try { db.exec("ROLLBACK"); } catch {} }
          return send(res, 500, { error: error?.message || "No se pudo convertir el presupuesto en pedido" });
        }
      }
      if (t === "purchase_requests" && p[2] === "public") {
        const params = new URL(req.url, "http://local").searchParams;
        const token = String(params.get("token") || "").trim();
        const request = token ? db.prepare("SELECT * FROM purchase_requests WHERE public_token=? LIMIT 1").get(token) : null;
        if (!request) return send(res, 404, { error: "Solicitud no encontrada o enlace caducado" });
        if (request.valid_until && String(request.valid_until).slice(0, 10) < new Date().toISOString().slice(0, 10)) return send(res, 410, { error: "La fecha límite de esta solicitud ya ha pasado" });
        let productIds = [];
        let supplierIds = [];
        try { productIds = JSON.parse(String(request.product_ids || "[]")); } catch {}
        try { supplierIds = JSON.parse(String(request.supplier_ids || "[]")); } catch {}
        const products = productIds.length ? db.prepare(`SELECT id,name,sku,unit,format FROM products WHERE id IN (${productIds.map(() => "?").join(",")}) ORDER BY name`).all(...productIds.map(Number)) : [];
        const supplierId = Number(params.get("supplier") || 0);
        if (!supplierId || !supplierIds.map(Number).includes(supplierId)) return send(res, 403, { error: "Proveedor no autorizado para esta solicitud" });
        const supplier = supplierId ? db.prepare("SELECT id,name,email,phone FROM suppliers WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(supplierId) : null;
        if (req.method === "GET") return send(res, 200, { code: request.code, request_type: request.request_type, notes: request.notes || "", status: request.status, valid_until: request.valid_until || null, supplier, products });
        if (req.method === "POST") {
          const d = await read(req);
          if (!supplierId || !supplierIds.map(Number).includes(supplierId)) return send(res, 400, { error: "Proveedor no autorizado para esta solicitud" });
          const lines = Array.isArray(d.lines) ? d.lines.filter((line) => productIds.map(Number).includes(Number(line.product_id))) : [];
          if (!lines.length) return send(res, 400, { error: "Indica al menos una respuesta de producto" });
          const now = new Date().toISOString();
          const existing = db.prepare("SELECT id FROM purchase_request_offers WHERE request_id=? AND supplier_id=? ORDER BY id DESC LIMIT 1").get(Number(request.id), supplierId);
          if (existing) db.prepare("UPDATE purchase_request_offers SET supplier_ref=?,contact_name=?,email=?,valid_until=?,delivery_days=?,notes=?,lines_json=?,status='Recibida',updated_at=? WHERE id=?").run(String(d.supplier_ref || "").trim(), String(d.contact_name || "").trim(), String(d.email || "").trim(), String(d.valid_until || "").trim(), Number(d.delivery_days || 0), String(d.notes || "").trim(), JSON.stringify(lines), now, Number(existing.id));
          else db.prepare("INSERT INTO purchase_request_offers(request_id,supplier_id,supplier_ref,contact_name,email,valid_until,delivery_days,notes,lines_json,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(Number(request.id), supplierId, String(d.supplier_ref || "").trim(), String(d.contact_name || "").trim(), String(d.email || "").trim(), String(d.valid_until || "").trim(), Number(d.delivery_days || 0), String(d.notes || "").trim(), JSON.stringify(lines), "Recibida", now, now);
          db.prepare("UPDATE purchase_requests SET status='Respuestas recibidas',updated_at=? WHERE id=? AND status NOT IN ('Cerrada','Cancelada')").run(now, Number(request.id));
          const supplierName = supplier?.name || `Proveedor #${supplierId}`;
          db.prepare("INSERT INTO notes(title,content,priority,module,record_id,important,completed,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run(`Respuesta de precios · ${supplierName}`, `El proveedor ${supplierName} ha respondido a la solicitud ${request.code}. Se han recibido ${lines.length} referencias para comparar.`, "Alta", "Compras", Number(request.id), 1, 0, now, now);
          recordAudit("Portal proveedor", "POST", `purchase_requests/${Number(request.id)}`, "Respuesta solicitud precios", JSON.stringify({ request_id: Number(request.id), supplier_id: supplierId, supplier_name: supplierName, lines: lines.length }));
          return send(res, 201, { ok: true, status: "Recibida" });
        }
      }
      if (t === "purchase_requests" && req.method === "POST" && !p[2]) {
        const d = await read(req);
        let productIds = [], supplierIds = [], channels = [];
        try { productIds = JSON.parse(String(d.product_ids || "[]")); } catch { productIds = Array.isArray(d.product_ids) ? d.product_ids : []; }
        try { supplierIds = JSON.parse(String(d.supplier_ids || "[]")); } catch { supplierIds = Array.isArray(d.supplier_ids) ? d.supplier_ids : []; }
        channels = Array.isArray(d.channels) ? d.channels.filter((value) => ["email", "web", "whatsapp"].includes(String(value))) : [];
        productIds = Array.from(new Set(productIds.map(Number).filter(Number.isInteger)));
        supplierIds = Array.from(new Set(supplierIds.map(Number).filter(Number.isInteger)));
        if (!productIds.length || !supplierIds.length) return send(res, 400, { error: "Selecciona al menos un producto y un proveedor" });
        const now = new Date().toISOString();
        const code = String(d.code || `SOL-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`);
        const token = randomBytes(18).toString("hex");
        const status = String(d.status || (channels.length ? "Preparada para enviar" : "Borrador"));
        const validUntil = String(d.valid_until || "").trim() || null;
        const created = db.prepare("INSERT INTO purchase_requests(code,request_type,status,product_ids,supplier_ids,notes,created_by,created_at,updated_at,public_token,channels,sent_at,valid_until) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, String(d.request_type || "Solicitud de oferta"), status, JSON.stringify(productIds), JSON.stringify(supplierIds), String(d.notes || ""), String(d.created_by || actor), now, now, token, JSON.stringify(channels), channels.length ? now : null, validUntil);
        const id = Number(created.lastInsertRowid);
        db.prepare("INSERT INTO notes(title,content,priority,module,record_id,important,completed,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run(`Solicitud de precios · ${code}`, `Solicitud preparada para ${supplierIds.length} proveedores y ${productIds.length} productos. Canales: ${channels.join(", ") || "pendiente de elegir"}.`, "Normal", "Compras", id, 0, 0, now, now);
        recordAudit(actor, "POST", `purchase_requests/${id}`, "Solicitud de precios", JSON.stringify({ id, code, product_ids: productIds, supplier_ids: supplierIds, channels }));
        return send(res, 201, { id, code, status, public_token: token, channels });
      }
      if (t === "purchase_requests" && req.method === "POST" && p[2] && p[3] === "apply-offer") {
        const requestId = Number(p[2]);
        const body = await read(req);
        const request = db.prepare("SELECT * FROM purchase_requests WHERE id=?").get(requestId);
        const offer = db.prepare("SELECT * FROM purchase_request_offers WHERE id=? AND request_id=?").get(Number(body.offer_id), requestId);
        if (!request || !offer) return send(res, 404, { error: "Solicitud u oferta no encontrada" });
        let lines = [];
        try { lines = JSON.parse(String(offer.lines_json || "[]")); } catch {}
        if (!Array.isArray(lines) || !lines.length) return send(res, 400, { error: "La oferta no contiene líneas aplicables" });
        const now = new Date().toISOString();
        let applied = 0;
        for (const line of lines) {
          const productId = Number(line.product_id || 0);
          const supplierId = Number(offer.supplier_id || 0);
          if (!productId || !supplierId) continue;
          const values = { product_id: productId, supplier_id: supplierId, supplier_ref: String(line.supplier_ref || offer.supplier_ref || "").trim(), unit_cost: Number(line.unit_cost || 0), minimum_order: Number(line.minimum_order || 0), order_unit: String(line.order_unit || "caja"), lead_time_days: Number(line.lead_time_days || offer.delivery_days || 0), promotion: String(line.promotion || offer.notes || "").trim(), active: 1, updated_at: now, created_at: now };
          const existing = db.prepare("SELECT id FROM product_suppliers WHERE product_id=? AND supplier_id=? AND CAST(COALESCE(active,1) AS INTEGER)=1 ORDER BY id DESC LIMIT 1").get(productId, supplierId);
          if (existing) {
            const keys = Object.keys(values).filter((key) => hasColumn("product_suppliers", key));
            db.prepare(`UPDATE product_suppliers SET ${keys.filter((key) => key !== "created_at").map((key) => `${key}=?`).join(",")} WHERE id=?`).run(...keys.filter((key) => key !== "created_at").map((key) => values[key]), Number(existing.id));
          } else {
            const keys = Object.keys(values).filter((key) => hasColumn("product_suppliers", key));
            db.prepare(`INSERT INTO product_suppliers (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((key) => values[key]));
          }
          const productChanges = {};
          if (hasColumn("products", "primary_supplier_id")) productChanges.primary_supplier_id = supplierId;
          if (hasColumn("products", "supplier_id")) productChanges.supplier_id = supplierId;
          if (hasColumn("products", "cost_price") && Number.isFinite(Number(line.unit_cost))) productChanges.cost_price = Number(line.unit_cost || 0);
          if (Object.keys(productChanges).length) { productChanges.updated_at = now; const keys = Object.keys(productChanges).filter((key) => hasColumn("products", key)); db.prepare(`UPDATE products SET ${keys.map((key) => `${key}=?`).join(",")} WHERE id=?`).run(...keys.map((key) => productChanges[key]), productId); }
          if (hasColumn("product_price_history", "product_id")) db.prepare("INSERT INTO product_price_history(product_id,supplier_id,price_type,amount,valid_from,source,notes,created_at) VALUES(?,?,?,?,?,?,?,?)").run(productId, supplierId, "Coste", Number(line.unit_cost || 0), now, actor, `Oferta ${offer.id} · ${request.code}`, now);
          applied += 1;
        }
        db.prepare("UPDATE purchase_requests SET status='Oferta seleccionada',updated_at=?,validated_by=? WHERE id=?").run(now, actor, requestId);
        db.prepare("INSERT INTO notes(title,content,priority,module,record_id,important,completed,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(`Oferta seleccionada · ${request.code}`, `Se ha aplicado la oferta del proveedor #${offer.supplier_id} a ${applied} líneas.`, "Normal", "Compras", requestId, 0, 0, actor, now, now);
        recordAudit(actor, "POST", `purchase_requests/${requestId}/apply-offer`, "Aplicar oferta", JSON.stringify({ request_id: requestId, offer_id: Number(offer.id), supplier_id: Number(offer.supplier_id), lines: applied }));
        invalidateRelatedReadCaches("purchase_requests"); invalidateReadCache("products");
        return send(res, 200, { ok: true, request_id: requestId, offer_id: Number(offer.id), applied_lines: applied, status: "Oferta seleccionada" });
      }
      if (t === "purchase_requests" && req.method === "POST" && p[2] && p[3] === "create-order") {
        const requestId = Number(p[2]);
        const body = await read(req);
        const request = db.prepare("SELECT * FROM purchase_requests WHERE id=?").get(requestId);
        const offer = db.prepare("SELECT * FROM purchase_request_offers WHERE id=? AND request_id=?").get(Number(body.offer_id), requestId);
        if (!request || !offer) return send(res, 404, { error: "Solicitud u oferta no encontrada" });
        let lines = [];
        try { lines = JSON.parse(String(offer.lines_json || "[]")); } catch {}
        const productIds = (() => { try { const parsed = JSON.parse(String(request.product_ids || "[]")); return Array.isArray(parsed) ? parsed.map(Number) : []; } catch { return []; } })();
        const today = new Date().toISOString().slice(0, 10); const expectedDate = new Date(Date.now() + Number(offer.delivery_days || 0) * 86400000).toISOString().slice(0, 10); const code = `OC-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`; const now = new Date().toISOString();
        const orderLines = productIds.map((productId) => { const line = lines.find((item) => Number(item.product_id) === productId) || {}; const suggestion = db.prepare("SELECT suggested_quantity FROM purchase_suggestions WHERE product_id=? ORDER BY id DESC LIMIT 1").get(productId); const quantity = Number(line.quantity || suggestion?.suggested_quantity || 1); const unitCost = Number(line.unit_cost || 0); return { productId, quantity: Math.max(1, quantity), unitCost, amount: Math.max(1, quantity) * unitCost }; }).filter((line) => line.productId);
        if (!orderLines.length) return send(res, 400, { error: "No hay productos válidos para crear el pedido de compra" });
        const total = orderLines.reduce((sum, line) => sum + line.amount, 0);
        const order = db.prepare("INSERT INTO purchase_orders(code,supplier_id,status,order_date,expected_date,amount,notes,updated_at,request_id,validation_status) VALUES(?,?,?,?,?,?,?,?,?,?)").run(code, Number(offer.supplier_id), "Borrador", today, expectedDate, total, `Creado desde la oferta ${offer.id}. Requiere validación antes de enviarse.`, now, requestId, "Pendiente de validar");
        const orderId = Number(order.lastInsertRowid); for (const line of orderLines) db.prepare("INSERT INTO purchase_order_lines(purchase_order_id,product_id,quantity,unit_cost,amount) VALUES(?,?,?,?,?)").run(orderId, line.productId, line.quantity, line.unitCost, line.amount);
        db.prepare("UPDATE purchase_requests SET status='Pedido de compra creado',updated_at=?,validated_by=? WHERE id=?").run(now, actor, requestId); recordAudit(actor, "POST", `purchase_requests/${requestId}/create-order`, "Crear pedido de compra", JSON.stringify({ request_id: requestId, offer_id: Number(offer.id), purchase_order_id: orderId, lines: orderLines.length })); invalidateRelatedReadCaches("purchase_requests");
        return send(res, 201, { ok: true, id: orderId, code, amount: total, status: "Borrador" });
      }
      if (t === "web_registrations") {
        if (req.method === "GET") {
          const includeClosed = new URL(req.url, "http://local").searchParams.get("include_closed") === "1";
          return send(res, 200, db.prepare(`SELECT id,kind,company_name,commercial_name,tax_id,contact_name,email,phone,address,city,delivery_address,delivery_city,message,status,created_at,updated_at,reviewed_by,reviewed_at,crm_record_id,crm_record_type,rejection_reason FROM web_registrations ${includeClosed ? "" : "WHERE status NOT IN ('Validada','Rechazada')"} ORDER BY id DESC LIMIT 500`).all());
        }
        const d = await read(req);
        if (req.method === "POST") {
          const kind = ["cliente", "proveedor"].includes(String(d.kind)) ? String(d.kind) : "cliente";
          const companyName = String(d.company_name || "").trim();
          const commercialName = String(d.commercial_name || "").trim();
          const contactName = String(d.contact_name || "").trim();
          const email = String(d.email || "").trim();
          const deliveryAddress = String(d.delivery_address || d.address || "").trim();
          const deliveryCity = String(d.delivery_city || d.city || "").trim();
          if (!companyName || !commercialName || !contactName || !email) return send(res, 400, { error: "Razón social, nombre comercial, contacto y email son obligatorios" });
          if (kind === "cliente" && (!deliveryAddress || !deliveryCity)) return send(res, 400, { error: "La dirección y ciudad de entrega son obligatorias para el alta de cliente" });
          const password = String(d.password || "");
          if (password.length < 8) return send(res, 400, { error: "La contraseña debe tener al menos 8 caracteres" });
          const portalPasswordHash = createHash("sha256").update(password).digest("hex");
          const now = new Date().toISOString();
          const created = db.prepare("INSERT INTO web_registrations(kind,company_name,commercial_name,tax_id,contact_name,email,phone,address,city,delivery_address,delivery_city,message,status,created_at,updated_at,portal_password_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(kind, companyName, commercialName, String(d.tax_id || "").trim(), contactName, email, String(d.phone || "").trim(), String(d.address || "").trim(), String(d.city || "").trim(), deliveryAddress, deliveryCity, String(d.message || "").trim(), "Pendiente de validar", now, now, portalPasswordHash);
          const id = Number(created.lastInsertRowid);
          const label = kind === "proveedor" ? "proveedor" : "cliente";
          db.prepare("INSERT INTO notes(title,content,priority,module,record_id,important,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run(`Validar alta web · ${commercialName}`, `Solicitud de alta de ${label} recibida desde la web. Razón social: ${companyName}. Nombre comercial: ${commercialName}. Contacto: ${contactName}. Email: ${email}. Teléfono: ${String(d.phone || "").trim() || "No indicado"}. NIF/CIF: ${String(d.tax_id || "").trim() || "No indicado"}. Domicilio fiscal: ${String(d.address || "").trim() || "No indicado"}. Dirección de entrega: ${deliveryAddress || "No indicada"} · ${deliveryCity || ""}. ${String(d.message || "").trim()}`, "Alta", "Web", id, 1, now, now);
          recordAudit("Portal web", "POST", `web_registrations/${id}`, "Alta web", JSON.stringify({ id, kind, company_name: companyName, contact_name: contactName, email }));
          return send(res, 201, { id, status: "Pendiente de validar" });
        }
        if (req.method === "PUT" && p[2]) {
          const id = Number(p[2]);
          const status = ["Pendiente de validar", "Validada", "Rechazada"].includes(String(d.status)) ? String(d.status) : "Pendiente de validar";
          const now = new Date().toISOString();
          const registration = db.prepare("SELECT * FROM web_registrations WHERE id=?").get(id);
          if (!registration) return send(res, 404, { error: "Solicitud no encontrada" });
          let crmRecordId = registration.crm_record_id || null;
          let crmRecordType = registration.crm_record_type || null;
          let createdInCrm = false;
          if (status === "Validada" && !crmRecordId) {
            const table = String(registration.kind) === "proveedor" ? "suppliers" : "clients";
            crmRecordType = table === "suppliers" ? "proveedor" : "cliente";
            const taxId = String(registration.tax_id || "").trim();
            const email = String(registration.email || "").trim().toLowerCase();
            const companyName = String(registration.company_name || "").trim();
            const commercialName = String(registration.commercial_name || companyName).trim();
            const existing = table === "suppliers"
              ? (taxId && hasColumn(table, "tax_id") ? db.prepare("SELECT id FROM suppliers WHERE LOWER(TRIM(COALESCE(tax_id,'')))=LOWER(TRIM(?)) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(taxId) : null)
                || (email ? db.prepare("SELECT id FROM suppliers WHERE LOWER(TRIM(COALESCE(email,'')))=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(email) : null)
                || db.prepare("SELECT id FROM suppliers WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(companyName)
              : (taxId && hasColumn(table, "tax_id") ? db.prepare("SELECT id FROM clients WHERE LOWER(TRIM(COALESCE(tax_id,'')))=LOWER(TRIM(?)) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(taxId) : null)
                || (email ? db.prepare("SELECT id FROM clients WHERE LOWER(TRIM(COALESCE(email,'')))=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(email) : null)
                || db.prepare("SELECT id FROM clients WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(companyName);
            if (existing?.id) {
              crmRecordId = Number(existing.id);
              if (table === "clients" && hasColumn(table, "legal_name") && companyName) {
                db.prepare("UPDATE clients SET legal_name=COALESCE(NULLIF(legal_name,''),?) WHERE id=?").run(companyName, crmRecordId);
              }
              if (registration.portal_password_hash && hasColumn(table, "portal_password_hash")) {
                db.prepare(`UPDATE ${table} SET portal_password_hash=?,portal_access_enabled=1 WHERE id=?`).run(registration.portal_password_hash, crmRecordId);
              }
            } else {
              const values = { name: commercialName, legal_name: companyName, tax_id: taxId, contact: String(registration.contact_name || "").trim(), phone: String(registration.phone || "").trim(), email: String(registration.email || "").trim(), address: String(registration.address || "").trim(), city: String(registration.city || "").trim(), active: 1, portal_password_hash: registration.portal_password_hash || null, portal_access_enabled: registration.portal_password_hash ? 1 : 0, created_at: now, updated_at: now, source_system: "Portal web" };
              const keys = Object.keys(values).filter((key) => hasColumn(table, key));
              const inserted = db.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((key) => values[key]));
              crmRecordId = Number(inserted.lastInsertRowid);
              createdInCrm = true;
            }
            if (table === "clients" && crmRecordId) {
              const deliveryAddress = String(registration.delivery_address || registration.address || "").trim();
              const deliveryCity = String(registration.delivery_city || registration.city || "").trim();
              if (deliveryAddress && deliveryCity) {
                const deliveryGeo = await geocodeAddress(deliveryAddress, deliveryCity);
                const existingPoint = db.prepare("SELECT id,latitude,longitude FROM collection_points WHERE client_id=? AND LOWER(TRIM(COALESCE(address,'')))=LOWER(TRIM(?)) AND LOWER(TRIM(COALESCE(city,'')))=LOWER(TRIM(?)) LIMIT 1").get(crmRecordId, deliveryAddress, deliveryCity);
                if (existingPoint) {
                  const hasCoordinates = Number.isFinite(Number(existingPoint.latitude)) && Number.isFinite(Number(existingPoint.longitude));
                  if (!hasCoordinates && Number.isFinite(Number(deliveryGeo.latitude)) && Number.isFinite(Number(deliveryGeo.longitude))) {
                    db.prepare("UPDATE collection_points SET latitude=?,longitude=?,geocoded_at=?,geocoding_status=? WHERE id=?").run(deliveryGeo.latitude, deliveryGeo.longitude, deliveryGeo.geocoded_at, deliveryGeo.geocoding_status, Number(existingPoint.id));
                  }
                } else {
                  const code = `LOC-WEB-${id}`;
                  db.prepare("INSERT OR IGNORE INTO collection_points(code,name,client_id,address,city,contact,phone,email,latitude,longitude,geocoded_at,geocoding_status,notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, commercialName || "Dirección principal", crmRecordId, deliveryAddress, deliveryCity, String(registration.contact_name || "").trim(), String(registration.phone || "").trim(), String(registration.email || "").trim(), deliveryGeo.latitude, deliveryGeo.longitude, deliveryGeo.geocoded_at, deliveryGeo.geocoding_status, "Ubicación principal indicada en el alta del portal cliente.");
                }
              }
            }
            db.prepare("UPDATE notes SET completed=1,status='Resuelta',resolution=?,resolved_by=?,resolved_at=?,updated_at=? WHERE module='Web' AND record_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").run(`Alta validada y vinculada a ${crmRecordType} #${crmRecordId}`, actor, now, now, id);
          }
          const result = db.prepare("UPDATE web_registrations SET status=?,updated_at=?,reviewed_by=?,reviewed_at=?,crm_record_id=?,crm_record_type=?,rejection_reason=? WHERE id=?").run(status, now, actor, status === "Pendiente de validar" ? null : now, crmRecordId, crmRecordType, status === "Rechazada" ? String(d.rejection_reason || "").trim() || null : null, id);
          if (!result.changes) return send(res, 404, { error: "Solicitud no encontrada" });
          recordAudit(actor, "PUT", `web_registrations/${id}`, "Revisión alta web", JSON.stringify({ id, status, crm_record_id: crmRecordId, crm_record_type: crmRecordType, created_in_crm: createdInCrm }));
          invalidateRelatedReadCaches("web_registrations");
          const primaryDeliveryPoint = crmRecordType === "cliente" && crmRecordId ? db.prepare("SELECT geocoding_status,latitude,longitude FROM collection_points WHERE client_id=? ORDER BY id DESC LIMIT 1").get(crmRecordId) : null;
          return send(res, 200, { id, status, crm_record_id: crmRecordId, crm_record_type: crmRecordType, created_in_crm: createdInCrm, delivery_geocoding_status: primaryDeliveryPoint?.geocoding_status || null, delivery_geocoded: Number.isFinite(Number(primaryDeliveryPoint?.latitude)) && Number.isFinite(Number(primaryDeliveryPoint?.longitude)), reviewed_by: actor, reviewed_at: now });
        }
      }
      if (t === "assistant" && req.method === "POST" && p[2] === "adjust-order-line") {
        const d = await read(req);
        const orderIdentifier = String(d.order_identifier || "").trim();
        const productQuery = String(d.product_query || "").trim().toLowerCase();
        const delta = Number(d.delta_units);
        if (!Number.isFinite(delta) || delta === 0) return send(res, 400, { error: "El ajuste debe indicar una cantidad distinta de cero" });
        const activeStatuses = ["Nuevo", "Pendiente", "Confirmado", "Preparando", "Preparado", "Preparado con incidencia"];
        let orders = orderIdentifier
          ? db.prepare("SELECT * FROM orders WHERE (CAST(id AS TEXT)=? OR LOWER(code)=LOWER(?)) AND CAST(COALESCE(deleted,0) AS INTEGER)=0").all(orderIdentifier, orderIdentifier)
          : db.prepare(`SELECT * FROM orders WHERE status IN (${activeStatuses.map(() => "?").join(",")}) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1`).all(...activeStatuses);
        if (!orders.length) return send(res, 404, { error: "No encuentro el pedido activo indicado" });
        if (orders.length > 1) return send(res, 409, { error: "Hay varios pedidos que coinciden", choices: orders.slice(0, 8).map((row) => ({ id: row.id, code: row.code, status: row.status })) });
        const order = orders[0];
        if (["Enviado", "En reparto", "Entregado", "Cancelado"].includes(String(order.status || ""))) return send(res, 409, { error: "Ese pedido ya no admite modificaciones" });
        const lines = db.prepare("SELECT ol.*,COALESCE(NULLIF(TRIM(ol.product_name_snapshot),''),p.name) product_name,p.sku FROM order_lines ol LEFT JOIN products p ON p.id=ol.product_id WHERE ol.order_id=? ORDER BY ol.id").all(Number(order.id));
        const matches = productQuery
          ? lines.filter((line) => `${line.product_name || ""} ${line.sku || ""}`.toLowerCase().includes(productQuery))
          : lines;
        if (!matches.length) return send(res, 404, { error: "No encuentro ese producto dentro del pedido", order: { id: order.id, code: order.code } });
        if (matches.length > 1) return send(res, 409, { error: "Hay varias líneas que coinciden", choices: matches.map((line) => ({ id: line.id, product: line.product_name, quantity: line.quantity, unit: line.quantity_unit || "unidad" })) });
        const line = matches[0];
        const current = Number(line.quantity || 0);
        const next = current + delta;
        if (next < 0) return send(res, 400, { error: "El ajuste dejaría una cantidad negativa", current_quantity: current });
        const preview = { order_id: Number(order.id), order_code: order.code, line_id: Number(line.id), product: line.product_name || `Producto #${line.product_id}`, current_quantity: current, requested_delta: delta, proposed_quantity: next, quantity_unit: line.quantity_unit || "unidad", reserved_delta: next - current };
        if (!d.confirm) return send(res, 200, { ok: false, requires_confirmation: true, preview });
        db.prepare("UPDATE order_lines SET quantity=?,quantity_requested=?,amount=?,updated_at=? WHERE id=?").run(next, next, next * Number(line.unit_price || 0) * (1 - Number(line.discount || 0) / 100), new Date().toISOString(), Number(line.id));
        db.prepare("UPDATE products SET stock_reserved=MAX(0,COALESCE(stock_reserved,0)+?) WHERE id=?").run(next - current, Number(line.product_id));
        const total = db.prepare("SELECT COALESCE(SUM(amount),0) amount FROM order_lines WHERE order_id=?").get(Number(order.id)).amount;
        db.prepare("UPDATE orders SET amount=?,updated_at=? WHERE id=?").run(Number(total || 0), new Date().toISOString(), Number(order.id));
        recordAudit(actor, "POST", `assistant/adjust-order-line/${line.id}`, "Ajuste de línea", JSON.stringify({ ...preview, confirmed: true }));
        return send(res, 200, { ok: true, preview: { ...preview, final_quantity: next, order_amount: Number(total || 0) } });
      }
      if (t === "shipments" && req.method === "GET" && p[2] && p[3] === "delivery-proof") {
        const shipment = db.prepare("SELECT id,code,order_id,status,delivery_signature_data,delivery_recipient_name,delivery_signature_status,delivery_signature_at,delivery_signature_by,delivery_signature_note,delivery_attachments_json FROM shipments WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(p[2]));
        if (!shipment) return send(res, 404, { error: "Envío no encontrado" });
        return send(res, 200, shipment);
      }
      if (t === "shipments" && req.method === "POST" && p[2] && p[3] === "delivery-status") {
        const shipmentId = Number(p[2]);
        const body = await read(req);
        const shipment = db.prepare("SELECT * FROM shipments WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(shipmentId);
        if (!shipment) return send(res, 404, { error: "Envío no encontrado" });
        const delivered = String(body.status || "").trim() === "Entregado";
        const nextStatus = delivered ? "Entregado" : "Enviado";
        const now = new Date().toISOString();
        db.prepare("UPDATE shipments SET status=?,delivered_at=?,delivered_by=?,updated_at=? WHERE id=?").run(nextStatus, delivered ? (shipment.delivered_at || now) : null, delivered ? actor : null, now, shipmentId);
        if (shipment.order_id) db.prepare("UPDATE orders SET status=?,updated_at=? WHERE id=?").run(nextStatus, now, Number(shipment.order_id));
        const deliveryNote = shipment.order_id ? db.prepare("SELECT id FROM delivery_notes WHERE order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(Number(shipment.order_id)) : null;
        if (deliveryNote?.id) {
          db.prepare("UPDATE delivery_notes SET status=?,updated_at=? WHERE id=?").run(delivered ? "Entregado" : "Pendiente", now, Number(deliveryNote.id));
          markCommercialDocumentPdfStale("delivery", Number(deliveryNote.id));
        }
        db.prepare("UPDATE delivery_route_stops SET status=?,updated_at=? WHERE shipment_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").run(delivered ? "Entregado" : "Pendiente", now, shipmentId);
        recordAudit(actor, "POST", `shipments/${shipmentId}/delivery-status`, delivered ? "Marcar entrega" : "Deshacer entrega", JSON.stringify({ shipment_id: shipmentId, status: nextStatus, order_id: shipment.order_id || null }));
        invalidateRelatedReadCaches("shipments");
        invalidateRelatedReadCaches("orders");
        invalidateRelatedReadCaches("delivery_notes");
        return send(res, 200, db.prepare("SELECT * FROM shipments WHERE id=?").get(shipmentId));
      }
      if (t === "shipments" && req.method === "POST" && p[2] && p[3] === "delivery-confirmation") {
        const shipmentId = Number(p[2]);
        const body = await read(req);
        const shipment = db.prepare("SELECT * FROM shipments WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(shipmentId);
        if (!shipment) return send(res, 404, { error: "Envío no encontrado" });
        const signatureStatus = String(body.signature_status || "").trim();
        const allowedStatuses = ["Firmado", "Sin firma", "Rechazó firmar"];
        if (!allowedStatuses.includes(signatureStatus)) return send(res, 400, { error: "Indica si la entrega queda firmada, sin firma o con rechazo de firma" });
        const signatureData = String(body.signature_data || "").trim();
        const recipientName = String(body.recipient_name || "").trim();
        const note = String(body.note || "").trim();
        const rawPhotos = Array.isArray(body.photos) ? body.photos.slice(0, 4) : [];
        if (signatureStatus === "Firmado" && (!signatureData.startsWith("data:image/") || signatureData.length < 120)) return send(res, 400, { error: "Dibuja la firma antes de confirmar la entrega" });
        if (signatureStatus === "Firmado" && !recipientName) return send(res, 400, { error: "Indica quién recibe la mercancía" });
        if (signatureStatus !== "Firmado" && !note) return send(res, 400, { error: "Deja una observación explicando por qué no hay firma" });
        if (signatureData.length > 2200000) return send(res, 400, { error: "La firma ocupa demasiado. Borra y vuelve a firmar con un trazo más sencillo" });
        const deliveryPhotos = [];
        for (let index = 0; index < rawPhotos.length; index += 1) {
          const photo = rawPhotos[index] || {};
          const data = String(photo.data || "").trim();
          if (!data.startsWith("data:image/")) return send(res, 400, { error: "Una de las fotografías no tiene un formato válido" });
          if (data.length > 6000000) return send(res, 400, { error: "Cada fotografía de entrega debe ocupar menos de 4 MB" });
          let uploaded = null;
          try { uploaded = await uploadDeliveryProofAttachment(data, String(shipment.code || `ENV-${shipmentId}`), index); } catch {}
          deliveryPhotos.push(uploaded || { name: String(photo.name || `entrega-${index + 1}.jpg`), mime: String(photo.mime || "image/jpeg"), data });
        }
        const now = new Date().toISOString();
        const result = db.prepare(`UPDATE shipments SET status='Entregado',delivered_at=?,delivered_by=?,delivery_signature_data=?,delivery_recipient_name=?,delivery_signature_status=?,delivery_signature_at=?,delivery_signature_by=?,delivery_signature_note=?,delivery_attachments_json=?,updated_at=? WHERE id=?`).run(
          now,
          actor,
          signatureStatus === "Firmado" ? signatureData : null,
          recipientName || null,
          signatureStatus,
          signatureStatus === "Firmado" ? now : null,
          signatureStatus === "Firmado" ? actor : null,
          note || null,
          JSON.stringify(deliveryPhotos),
          now,
          shipmentId,
        );
        if (!result.changes) return send(res, 404, { error: "No se pudo confirmar la entrega" });
        if (shipment.order_id) db.prepare("UPDATE orders SET status='Entregado',updated_at=? WHERE id=?").run(now, Number(shipment.order_id));
        const deliveryNote = shipment.order_id ? db.prepare("SELECT id FROM delivery_notes WHERE order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(Number(shipment.order_id)) : null;
        if (deliveryNote?.id) {
          db.prepare("UPDATE delivery_notes SET status='Entregado',updated_at=? WHERE id=?").run(now, Number(deliveryNote.id));
          markCommercialDocumentPdfStale("delivery", Number(deliveryNote.id));
        }
        // Sincroniza la parada aunque el cliente rechace firmar: la entrega
        // queda hecha, pero la ruta conserva la incidencia para seguimiento.
        const routeStopStatus = signatureStatus === "Rechazó firmar" ? "Incidencia" : "Entregado";
        db.prepare("UPDATE delivery_route_stops SET status=?,updated_at=? WHERE shipment_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").run(routeStopStatus, now, shipmentId);
        recordAudit(actor, "POST", `shipments/${shipmentId}/delivery-confirmation`, "Confirmar entrega", JSON.stringify({ shipment_id: shipmentId, order_id: shipment.order_id || null, signature_status: signatureStatus, recipient_name: recipientName || null, note: note || null }));
        invalidateRelatedReadCaches("shipments");
        invalidateRelatedReadCaches("orders");
        invalidateRelatedReadCaches("delivery_notes");
        const updated = db.prepare("SELECT * FROM shipments WHERE id=?").get(shipmentId);
        return send(res, 200, updated);
      }
      if (t === "shipments" && req.method === "POST" && p[2] && p[3] === "payment-receipt") {
        const shipmentId = Number(p[2]);
        const body = await read(req);
        const shipment = db.prepare("SELECT * FROM shipments WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(shipmentId);
        if (!shipment) return send(res, 404, { error: "Envío no encontrado" });
        const paymentStatus = String(body.payment_status || "Pendiente").trim();
        if (!["Pendiente", "Recibido", "No recibido"].includes(paymentStatus)) return send(res, 400, { error: "El estado del cobro no es válido" });
        const amount = body.amount === "" || body.amount === null || body.amount === undefined ? 0 : Number(body.amount);
        if (!Number.isFinite(amount) || amount < 0) return send(res, 400, { error: "El importe recibido no es válido" });
        const rawAttachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 4) : [];
        let existingAttachments = [];
        try { existingAttachments = JSON.parse(String(shipment.payment_received_attachments_json || "[]")); } catch {}
        if (!Array.isArray(existingAttachments)) existingAttachments = [];
        const attachments = existingAttachments.slice(0, 4);
        for (let index = 0; index < rawAttachments.length; index += 1) {
          const item = rawAttachments[index] || {};
          const data = String(item.data || "").trim();
          if (!(data.startsWith("data:image/") || data.startsWith("data:application/pdf"))) return send(res, 400, { error: "El talón o justificante debe ser una imagen o un PDF" });
          if (data.length > 8000000) return send(res, 400, { error: "Cada justificante debe ocupar menos de 6 MB" });
          let uploaded = null;
          if (data.startsWith("data:image/")) {
            try { uploaded = await uploadDeliveryProofAttachment(data, `${shipment.code}-cobro`, index); } catch {}
          }
          if (attachments.length < 4) attachments.push(uploaded || { name: String(item.name || `justificante-cobro-${index + 1}`), mime: String(item.mime || (data.startsWith("data:application/pdf") ? "application/pdf" : "image/jpeg")), data });
        }
        const now = new Date().toISOString();
        db.prepare(`UPDATE shipments SET payment_received_status=?,payment_received_amount=?,payment_received_method=?,payment_received_reference=?,payment_received_note=?,payment_received_at=?,payment_received_by=?,payment_received_attachments_json=?,updated_at=? WHERE id=?`).run(
          paymentStatus,
          amount,
          String(body.method || "").trim() || null,
          String(body.reference || "").trim() || null,
          String(body.note || "").trim() || null,
          paymentStatus === "Pendiente" ? null : now,
          paymentStatus === "Pendiente" ? null : actor,
          JSON.stringify(attachments),
          now,
          shipmentId,
        );
        let linkedInvoiceId = null;
        if (paymentStatus === "Recibido" && amount > 0 && shipment.order_id) {
          const invoice = db.prepare(`SELECT i.id FROM invoices i WHERE CAST(COALESCE(i.deleted,0) AS INTEGER)=0 AND (i.order_id=? OR EXISTS(SELECT 1 FROM invoice_orders io WHERE io.invoice_id=i.id AND io.order_id=?)) ORDER BY i.id DESC LIMIT 1`).get(Number(shipment.order_id), Number(shipment.order_id));
          if (invoice?.id) {
            linkedInvoiceId = Number(invoice.id);
            const sourceNote = `Cobro recibido en reparto · ${shipment.code}`;
            const existingPayment = db.prepare("SELECT id FROM payments WHERE invoice_id=? AND notes LIKE ? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(linkedInvoiceId, `%${shipment.code}%`);
            const paymentDate = now.slice(0, 10);
            if (existingPayment?.id) {
              const updateFields = ["amount=?", "payment_date=?", "method=?", "notes=?", "updated_at=?"];
              const updateValues = [amount, paymentDate, String(body.method || "").trim() || "Otro", sourceNote, now];
              if (hasColumn("payments", "reference")) { updateFields.splice(3, 0, "reference=?"); updateValues.splice(3, 0, String(body.reference || "").trim() || null); }
              db.prepare(`UPDATE payments SET ${updateFields.join(",")} WHERE id=?`).run(...updateValues, Number(existingPayment.id));
            } else {
              const columns = ["invoice_id", "amount", "payment_date", "method", "notes", "created_at", "updated_at"];
              const values = [linkedInvoiceId, amount, paymentDate, String(body.method || "").trim() || "Otro", sourceNote, now, now];
              if (hasColumn("payments", "reference")) { columns.splice(4, 0, "reference"); values.splice(4, 0, String(body.reference || "").trim() || null); }
              db.prepare(`INSERT INTO payments(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).run(...values);
            }
            recalculateInvoicePaymentStatus(linkedInvoiceId, actor);
          }
        }
        recordAudit(actor, "POST", `shipments/${shipmentId}/payment-receipt`, "Registrar talón o cobro recibido", JSON.stringify({ shipment_id: shipmentId, order_id: shipment.order_id || null, invoice_id: linkedInvoiceId, payment_status: paymentStatus, amount, method: body.method || null, reference: body.reference || null, attachments: attachments.length }));
        invalidateRelatedReadCaches("shipments");
        return send(res, 200, db.prepare("SELECT * FROM shipments WHERE id=?").get(shipmentId));
      }
      if (t === "goods_receipt_incidents" && req.method === "POST" && p[2] && p[3] === "claim") {
        const incidentId = Number(p[2]);
        const incident = db.prepare("SELECT gi.*,gr.code receipt_code,s.name supplier_name,s.email supplier_email FROM goods_receipt_incidents gi JOIN goods_receipts gr ON gr.id=gi.receipt_id LEFT JOIN suppliers s ON s.id=gi.supplier_id WHERE gi.id=? AND CAST(COALESCE(gi.deleted,0) AS INTEGER)=0").get(incidentId);
        if (!incident) return send(res, 404, { error: "Incidencia no encontrada" });
        const d = await read(req);
        const now = new Date().toISOString();
        const message = String(d.message || `Reclamación por ${incident.type || "incidencia"} en la entrada ${incident.receipt_code}. ${incident.description || "Revisar mercancía recibida y aplicar la solución acordada."}`).trim();
        db.prepare("UPDATE goods_receipt_incidents SET claim_status='Preparada',claim_message=?,claim_created_by=?,claim_created_at=?,updated_at=? WHERE id=?").run(message, actor, now, now, incidentId);
        db.prepare("INSERT INTO notes(title,content,priority,module,record_id,important,completed,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(`Reclamación a proveedor · ${incident.supplier_name || `Proveedor #${incident.supplier_id}`}`, `${message}\n\nProveedor: ${incident.supplier_name || "Sin nombre"}${incident.supplier_email ? ` · ${incident.supplier_email}` : ""}\nEntrada: ${incident.receipt_code}\nIncidencia: ${incident.type || "Incidencia"}`, "Alta", "Entradas", Number(incident.receipt_id), 1, 0, actor, now, now);
        recordAudit(actor, "POST", `goods_receipt_incidents/${incidentId}/claim`, "Reclamación a proveedor", JSON.stringify({ incident_id: incidentId, receipt_id: Number(incident.receipt_id), supplier_id: Number(incident.supplier_id), supplier_email: incident.supplier_email || null }));
        invalidateRelatedReadCaches("goods_receipt_incidents");
        return send(res, 200, { id: incidentId, claim_status: "Preparada", claim_message: message, claim_created_by: actor, claim_created_at: now, supplier_email: incident.supplier_email || null });
      }
      if (t === "goods_receipt_lines" && req.method === "PUT" && p[2] && p[3] === "location") {
        const lineId = Number(p[2]);
        const body = await read(req);
        const line = db.prepare("SELECT gl.id,gl.receipt_id,p.warehouse_location FROM goods_receipt_lines gl LEFT JOIN products p ON p.id=gl.product_id WHERE gl.id=? AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0").get(lineId);
        if (!line) return send(res, 404, { error: "Línea de entrada no encontrada" });
        const mode = String(body.mode || "scan").trim().toLowerCase() === "manual" ? "manual" : "scan";
        const scannedCode = String(body.scanned_code || "").trim();
        const expectedCode = String(line.warehouse_location || "").trim();
        const normalizeLocation = (value) => String(value || "").trim().toLocaleUpperCase("es-ES").replace(/\s+/g, "");
        let status = "Pendiente";
        if (mode === "manual") status = "Validada manualmente";
        else if (scannedCode && expectedCode && normalizeLocation(scannedCode) === normalizeLocation(expectedCode)) status = "Validada por lectura";
        else if (scannedCode) status = "No coincide";
        const now = new Date().toISOString();
        const updated = db.prepare("UPDATE goods_receipt_lines SET location_verified_status=?,location_verified_code=?,location_verified_reason=?,location_verified_by=?,location_verified_at=?,updated_at=? WHERE id=?").run(status, scannedCode || null, String(body.reason || "").trim() || null, mode === "manual" || status === "Validada por lectura" ? actor : null, status === "Pendiente" ? null : now, now, lineId);
        if (!updated.changes) return send(res, 404, { error: "No se pudo actualizar la validación de ubicación" });
        const current = db.prepare("SELECT gl.*,p.name product_name,p.sku,p.warehouse_location,sp.name substitute_product_name FROM goods_receipt_lines gl LEFT JOIN products p ON p.id=gl.product_id LEFT JOIN products sp ON sp.id=gl.substitute_product_id WHERE gl.id=?").get(lineId);
        recordAudit(actor, "PUT", `goods_receipt_lines/${lineId}/location`, "Validar ubicación de entrada", JSON.stringify({ receipt_id: Number(line.receipt_id), status, scanned_code: scannedCode || null, expected_code: expectedCode || null, mode }));
        invalidateRelatedReadCaches("goods_receipt_lines");
        return send(res, 200, current);
      }
      if (t === "goods_receipts" && req.method === "GET" && !p[2]) {
        const rows = db.prepare("SELECT gr.*,s.name supplier_name,c.name client_name,w.name warehouse_name,CASE WHEN COALESCE(gr.counterparty_type,'Proveedor')='Cliente' THEN c.name ELSE s.name END counterparty_name,po.code purchase_order_code,po.status purchase_order_status,pi.code purchase_invoice_code,pi.status purchase_invoice_status,(SELECT COUNT(*) FROM goods_receipt_lines gl WHERE gl.receipt_id=gr.id AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0) line_count,(SELECT COUNT(*) FROM goods_receipt_incidents gi WHERE gi.receipt_id=gr.id AND CAST(COALESCE(gi.deleted,0) AS INTEGER)=0) incident_count,(SELECT COALESCE(SUM(gl.economic_difference),0) FROM goods_receipt_lines gl WHERE gl.receipt_id=gr.id AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0) economic_difference FROM goods_receipts gr LEFT JOIN suppliers s ON s.id=gr.supplier_id LEFT JOIN clients c ON c.id=gr.client_id LEFT JOIN warehouses w ON w.id=gr.warehouse_id LEFT JOIN purchase_orders po ON po.id=gr.purchase_order_id LEFT JOIN invoices pi ON pi.id=gr.purchase_invoice_id WHERE CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 ORDER BY gr.receipt_date DESC,gr.id DESC LIMIT 500").all();
        return send(res, 200, rows);
      }
      if (t === "goods_receipts" && req.method === "GET" && p[2] === "detail") {
        const receiptId = Number(p[3]);
        const receipt = db.prepare("SELECT gr.*,s.name supplier_name,c.name client_name,w.name warehouse_name,CASE WHEN COALESCE(gr.counterparty_type,'Proveedor')='Cliente' THEN c.name ELSE s.name END counterparty_name,po.code purchase_order_code,pi.code purchase_invoice_code,pi.status purchase_invoice_status FROM goods_receipts gr LEFT JOIN suppliers s ON s.id=gr.supplier_id LEFT JOIN clients c ON c.id=gr.client_id LEFT JOIN warehouses w ON w.id=gr.warehouse_id LEFT JOIN purchase_orders po ON po.id=gr.purchase_order_id LEFT JOIN invoices pi ON pi.id=gr.purchase_invoice_id WHERE gr.id=? AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0").get(receiptId);
        if (!receipt) return send(res, 404, { error: "Entrada no encontrada" });
        const lines = db.prepare("SELECT gl.*,p.name product_name,p.sku,p.warehouse_location,p.warehouse_id AS product_warehouse_id,w2.name AS product_warehouse_name,sp.name substitute_product_name FROM goods_receipt_lines gl LEFT JOIN products p ON p.id=gl.product_id LEFT JOIN warehouses w2 ON w2.id=p.warehouse_id LEFT JOIN products sp ON sp.id=gl.substitute_product_id WHERE gl.receipt_id=? AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0 ORDER BY gl.id").all(receiptId);
        const incidentRows = db.prepare("SELECT gi.*,p.name product_name,sp.name substitute_product_name FROM goods_receipt_incidents gi LEFT JOIN goods_receipt_lines gl ON gl.id=gi.receipt_line_id LEFT JOIN products p ON p.id=gl.product_id LEFT JOIN products sp ON sp.id=gi.substitute_product_id WHERE gi.receipt_id=? AND CAST(COALESCE(gi.deleted,0) AS INTEGER)=0 ORDER BY gi.id").all(receiptId);
        const incidents = incidentRows.map((incident) => { let attachments = []; try { attachments = JSON.parse(String(incident.attachments_json || "[]")); } catch {} return { ...incident, attachments: Array.isArray(attachments) ? attachments : [] }; });
        return send(res, 200, { ...receipt, lines, incidents });
      }
      if (t === "goods_receipts" && req.method === "POST" && p[2] === "receive") {
        const d = await read(req);
        const counterpartyType = String(d.counterparty_type || "Proveedor") === "Cliente" ? "Cliente" : "Proveedor";
        const supplierId = counterpartyType === "Proveedor" ? Number(d.supplier_id || 0) : 0;
        const clientId = counterpartyType === "Cliente" ? Number(d.client_id || 0) : null;
        const warehouseId = Number(d.warehouse_id || 0);
        const purchaseOrderId = Number(d.purchase_order_id || 0) || null;
        const purchaseInvoiceId = Number(d.purchase_invoice_id || 0) || null;
        const receiptDate = String(d.receipt_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
        const inputLines = Array.isArray(d.lines) ? d.lines : [];
        const supplier = supplierId ? db.prepare("SELECT id,name FROM suppliers WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(supplierId) : null;
        const client = clientId ? db.prepare("SELECT id,name FROM clients WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(clientId) : null;
        const warehouse = warehouseId ? db.prepare("SELECT id,name FROM warehouses WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(warehouseId) : null;
        if (counterpartyType === "Proveedor" && !supplier) return send(res, 400, { error: "Selecciona un proveedor para la entrada" });
        if (counterpartyType === "Cliente" && !client) return send(res, 400, { error: "Selecciona un cliente para la entrada" });
        if (!warehouse) return send(res, 400, { error: "Selecciona el almacén de destino" });
        if (counterpartyType === "Cliente" && (purchaseOrderId || purchaseInvoiceId)) return send(res, 400, { error: "Las entradas de cliente no pueden vincular un pedido o factura de compra" });
        if (purchaseOrderId && !db.prepare("SELECT id FROM purchase_orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(purchaseOrderId)) return send(res, 400, { error: "El pedido de compra no existe" });
        if (purchaseOrderId) {
          const pendingReceipt = db.prepare("SELECT id,code FROM goods_receipts WHERE purchase_order_id=? AND validation_status='Pendiente' AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(purchaseOrderId);
          if (pendingReceipt) return send(res, 409, { error: `El pedido ya tiene una entrada pendiente de validar (${pendingReceipt.code}). Abre esa entrada en “Entradas registradas” antes de registrar otra.` });
          const purchaseOrder = db.prepare("SELECT status FROM purchase_orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(purchaseOrderId);
          if (["Recibido", "Recibida"].includes(String(purchaseOrder?.status || ""))) return send(res, 409, { error: "Este pedido ya figura como recibido. No se puede registrar otra entrada." });
          const remaining = db.prepare("SELECT COALESCE(SUM(MAX(0,ordered.quantity-COALESCE(received.quantity,0))),0) remaining FROM (SELECT pol.product_id,SUM(pol.quantity) quantity FROM purchase_order_lines pol WHERE pol.purchase_order_id=? AND CAST(COALESCE(pol.deleted,0) AS INTEGER)=0 GROUP BY pol.product_id) ordered LEFT JOIN (SELECT gl.product_id,SUM(CASE WHEN gl.status='Producto equivocado' THEN 0 ELSE MAX(0,COALESCE(gl.received_quantity,0)-COALESCE(gl.damaged_quantity,0)-COALESCE(gl.substituted_quantity,0)) END) quantity FROM goods_receipt_lines gl JOIN goods_receipts gr ON gr.id=gl.receipt_id WHERE gr.purchase_order_id=? AND gr.validation_status='Validada' AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0 GROUP BY gl.product_id) received ON received.product_id=ordered.product_id").get(purchaseOrderId, purchaseOrderId);
          if (Number(remaining?.remaining || 0) <= 0.0001) return send(res, 409, { error: "Este pedido ya se recibió por completo. No quedan cantidades pendientes de entrada." });
        }
        if (purchaseInvoiceId && !db.prepare("SELECT id FROM invoices WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(purchaseInvoiceId)) return send(res, 400, { error: "La factura de compra no existe" });
        if (!inputLines.length) return send(res, 400, { error: "Añade al menos un producto a la entrada" });
        const now = new Date().toISOString();
        const lines = [];
        for (const input of inputLines) {
          const productId = Number(input.product_id || 0);
          const product = productId ? db.prepare("SELECT id,name,sku,unit,stock,deleted FROM products WHERE id=?").get(productId) : null;
          const expected = Number(input.expected_quantity || 0);
          const received = Number(input.received_quantity || 0);
          const damaged = Math.min(received, Math.max(0, Number(input.damaged_quantity || 0)));
          const substituted = Math.min(received, Math.max(0, Number(input.substituted_quantity || 0)));
          const substituteProductId = Number(input.substitute_product_id || 0) || null;
          const lotCode = String(input.lot_code || "").trim().slice(0, 120);
          const expiryDate = String(input.expiry_date || "").trim().slice(0, 10) || null;
          const quantityUnit = String(input.quantity_unit || product?.unit || "unidad").trim().slice(0, 40) || "unidad";
          const productLabel = String(input.product_name || input.name || product?.name || `ID ${productId || "no indicado"}`).trim();
          const productReference = String(input.sku || product?.sku || "").trim();
          const productDescription = `“${productLabel}”${productReference ? ` (${productReference})` : ""}`;
          if (!product) return send(res, 400, { error: `El producto ${productDescription} ya no existe en el catálogo. Actualiza la línea del pedido antes de recibirlo.` });
          if (Number(product.deleted || 0) !== 0) {
            const linkedPurchaseOrderLine = purchaseOrderId && db.prepare("SELECT id FROM purchase_order_lines WHERE purchase_order_id=? AND product_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(purchaseOrderId, productId);
            if (!linkedPurchaseOrderLine) return send(res, 400, { error: `El producto ${productDescription} está dado de baja. Reactívalo en Productos antes de recibirlo.` });
          }
          if (!Number.isFinite(expected) || expected < 0 || !Number.isFinite(received) || received < 0) return send(res, 400, { error: `Cantidad no válida para ${product.name}` });
          if (expiryDate && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) return send(res, 400, { error: `Fecha de caducidad no válida para ${product.name}` });
          if (substituted > 0 && !substituteProductId) return send(res, 400, { error: `Selecciona el producto sustituto para ${product.name}` });
          if (substituteProductId && !db.prepare("SELECT id FROM products WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(substituteProductId)) return send(res, 400, { error: `El producto sustituto de ${product.name} no existe` });
          const rawAttachments = Array.isArray(input.attachments) ? input.attachments : [];
          if (input.attachment_data) rawAttachments.unshift({ name: input.attachment_name, mime: input.attachment_mime, data: input.attachment_data });
          if (expected === 0 && received === 0 && !String(input.notes || input.incident_description || "").trim() && !rawAttachments.length && damaged === 0 && substituted === 0) continue;
          const requestedStatus = ["Pendiente", "Correcta", "Diferencia", "Producto equivocado", "Dañado", "Sustituido"].includes(String(input.status)) ? String(input.status) : "Pendiente";
          const status = requestedStatus === "Correcta" && expected !== received ? "Diferencia" : requestedStatus;
          if (status === "Sustituido" && substituted <= 0) return send(res, 400, { error: `Indica cuántas unidades de ${product.name} fueron sustituidas y selecciona el producto recibido.` });
          const attachments = [];
          for (let index = 0; index < rawAttachments.length; index += 1) {
            const attachment = rawAttachments[index] || {};
            const data = String(attachment.data || "");
            if (!data.startsWith("data:image/")) continue;
            let uploaded = null;
            try { uploaded = await uploadReceiptAttachment(data, String(d.code || "entrada"), product.name, index); } catch {}
            attachments.push(uploaded || { name: String(attachment.name || `incidencia-${index + 1}.jpg`), mime: String(attachment.mime || "image/jpeg"), data });
          }
          const expectedValue = expected * Math.max(0, Number(input.unit_cost || 0));
          const receivedValue = received * Math.max(0, Number(input.unit_cost || 0));
          const effectiveDamaged = status === "Dañado" && damaged === 0 ? received : damaged;
          lines.push({ productId, product, expected, received, damaged: effectiveDamaged, substituted, substituteProductId, lotCode, expiryDate, quantityUnit, unitCost: Math.max(0, Number(input.unit_cost || 0)), expectedValue, receivedValue, economicDifference: receivedValue - expectedValue, status, notes: String(input.notes || "").trim(), incidentDescription: String(input.incident_description || "").trim(), attachments });
        }
        if (!lines.length) return send(res, 400, { error: "Las líneas deben tener alguna cantidad recibida o una incidencia" });
        const hasIncident = lines.some((line) => (line.status !== "Correcta" && line.status !== "Pendiente") || line.incidentDescription || line.attachments.length || line.damaged > 0 || line.substituted > 0 || (line.expected !== line.received));
        const code = String(d.code || `ENT-${new Date().getFullYear()}-${String(Date.now()).slice(-7)}`);
        const status = hasIncident ? "Con incidencia" : "Recepcionada";
        const validationStatus = ["Pendiente", "Validada", "Rechazada"].includes(String(d.validation_status)) ? String(d.validation_status) : "Pendiente";
        if (validationStatus === "Validada" && lines.some((line) => line.status === "Pendiente")) return send(res, 400, { error: "Revisa el resultado de cada producto antes de validar la entrada" });
        const validatedBy = validationStatus === "Validada" ? String(d.validated_by || actor) : null;
        const validatedAt = validationStatus === "Validada" ? now : null;
        const stockOnValidation = d.stock_on_validation === undefined
          ? (d.stock_applied === undefined ? 1 : ([true, 1, "1", "true", "on"].includes(d.stock_applied) ? 1 : 0))
          : ([true, 1, "1", "true", "on"].includes(d.stock_on_validation) ? 1 : 0);
        let stockApplied = 0;
        let stockAddedQuantity = -1;
        let stockAppliedAt = null;
        let stockAppliedBy = null;
        if (!remoteMode) db.exec("BEGIN");
        try {
          if (purchaseOrderId) {
            const pendingReceipt = db.prepare("SELECT id,code FROM goods_receipts WHERE purchase_order_id=? AND validation_status='Pendiente' AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(purchaseOrderId);
            if (pendingReceipt) {
              if (!remoteMode) db.exec("ROLLBACK");
              return send(res, 409, { error: `El pedido ya tiene una entrada pendiente de validar (${pendingReceipt.code}). Abre esa entrada en “Entradas registradas” antes de registrar otra.` });
            }
            const linkedPurchaseOrder = db.prepare("SELECT status FROM purchase_orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(purchaseOrderId);
            if (["Recibido", "Recibida"].includes(String(linkedPurchaseOrder?.status || ""))) {
              if (!remoteMode) db.exec("ROLLBACK");
              return send(res, 409, { error: "Este pedido ya figura como recibido. No se puede registrar otra entrada." });
            }
            const remaining = db.prepare("SELECT COALESCE(SUM(MAX(0,ordered.quantity-COALESCE(received.quantity,0))),0) remaining FROM (SELECT pol.product_id,SUM(pol.quantity) quantity FROM purchase_order_lines pol WHERE pol.purchase_order_id=? AND CAST(COALESCE(pol.deleted,0) AS INTEGER)=0 GROUP BY pol.product_id) ordered LEFT JOIN (SELECT gl.product_id,SUM(CASE WHEN gl.status='Producto equivocado' THEN 0 ELSE MAX(0,COALESCE(gl.received_quantity,0)-COALESCE(gl.damaged_quantity,0)-COALESCE(gl.substituted_quantity,0)) END) quantity FROM goods_receipt_lines gl JOIN goods_receipts gr ON gr.id=gl.receipt_id WHERE gr.purchase_order_id=? AND gr.validation_status='Validada' AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0 GROUP BY gl.product_id) received ON received.product_id=ordered.product_id").get(purchaseOrderId, purchaseOrderId);
            if (Number(remaining?.remaining || 0) <= 0.0001) {
              if (!remoteMode) db.exec("ROLLBACK");
              return send(res, 409, { error: "Este pedido ya se recibió por completo. No quedan cantidades pendientes de entrada." });
            }
          }
          const created = db.prepare("INSERT INTO goods_receipts(code,supplier_id,client_id,counterparty_type,purchase_order_id,purchase_invoice_id,warehouse_id,receipt_date,status,validation_status,validated_by,validated_at,stock_applied,stock_on_validation,stock_applied_at,stock_applied_by,notes,created_by,received_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, supplierId, clientId, counterpartyType, purchaseOrderId, purchaseInvoiceId, warehouseId, receiptDate, status, validationStatus, validatedBy, validatedAt, stockApplied, stockOnValidation, stockAppliedAt, stockAppliedBy, String(d.notes || "").trim(), actor, String(d.received_by || actor), now, now);
          const receiptId = Number(created.lastInsertRowid);
          const insertLine = db.prepare("INSERT INTO goods_receipt_lines(receipt_id,product_id,product_name_snapshot,expected_quantity,received_quantity,quantity_unit,damaged_quantity,substituted_quantity,substitute_product_id,unit_cost,expected_value,received_value,economic_difference,status,lot_code,expiry_date,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
          const insertIncident = db.prepare("INSERT INTO goods_receipt_incidents(receipt_id,receipt_line_id,supplier_id,type,description,expected_quantity,received_quantity,damaged_quantity,substituted_quantity,substitute_product_id,economic_difference,status,attachment_name,attachment_mime,attachment_data,attachments_json,claim_status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
          const incidents = [];
          for (const line of lines) {
            const lineResult = insertLine.run(receiptId, line.productId, line.product.name, line.expected, line.received, line.quantityUnit, line.damaged, line.substituted, line.substituteProductId, line.unitCost, line.expectedValue, line.receivedValue, line.economicDifference, line.status, line.lotCode || null, line.expiryDate, line.notes, now, now);
            const lineId = Number(lineResult.lastInsertRowid);
            const incident = (line.status !== "Correcta" && line.status !== "Pendiente") || line.incidentDescription || line.attachments.length || line.damaged > 0 || line.substituted > 0 || line.expected !== line.received;
            if (incident) {
              const type = line.damaged > 0 ? "Dañado" : line.substituted > 0 ? "Sustituido" : line.status;
              const description = line.incidentDescription || (type === "Dañado" ? `Producto recibido dañado: ${line.damaged} unidades.` : type === "Sustituido" ? `Producto sustituido: ${line.substituted} unidades${line.substituteProductId ? "." : ". Falta indicar la referencia alternativa."}` : type === "Producto equivocado" ? "Producto recibido no corresponde con la referencia esperada." : `Diferencia de unidades: esperadas ${line.expected}, recibidas ${line.received}.`);
              const firstAttachment = line.attachments[0] || {};
              const incidentResult = insertIncident.run(receiptId, lineId, supplierId, type, description, line.expected, line.received, line.damaged, line.substituted, line.substituteProductId, line.economicDifference, "Abierta", firstAttachment.name || null, firstAttachment.mime || null, firstAttachment.data || null, JSON.stringify(line.attachments.map(({ data, ...attachment }) => data ? { ...attachment, data } : attachment)), "No reclamada", actor, now, now);
              incidents.push({ id: Number(incidentResult.lastInsertRowid), product_name: line.product.name, description });
            }
          }
          if (validationStatus === "Validada" && stockOnValidation) {
            const receipt = db.prepare("SELECT * FROM goods_receipts WHERE id=?").get(receiptId);
            applyGoodsReceiptStock(receipt, actor, now);
            stockApplied = 1;
            stockAddedQuantity = Number(db.prepare("SELECT stock_added_quantity FROM goods_receipts WHERE id=?").get(receiptId)?.stock_added_quantity || 0);
            stockAppliedAt = now;
            stockAppliedBy = actor;
          }
          if (purchaseOrderId && validationStatus === "Validada") {
            const ordered = new Map(db.prepare("SELECT product_id,SUM(quantity) quantity FROM purchase_order_lines WHERE purchase_order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 GROUP BY product_id").all(purchaseOrderId).map((line) => [Number(line.product_id), Number(line.quantity || 0)]));
            const alreadyReceived = new Map(db.prepare("SELECT gl.product_id,SUM(CASE WHEN gl.status='Producto equivocado' THEN 0 ELSE MAX(0,COALESCE(gl.received_quantity,0)-COALESCE(gl.damaged_quantity,0)-COALESCE(gl.substituted_quantity,0)) END) quantity FROM goods_receipt_lines gl JOIN goods_receipts gr ON gr.id=gl.receipt_id WHERE gr.purchase_order_id=? AND gr.validation_status='Validada' AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0 GROUP BY gl.product_id").all(purchaseOrderId).map((line) => [Number(line.product_id), Number(line.quantity || 0)]));
            const partial = [...ordered.entries()].some(([productId, quantity]) => Number(alreadyReceived.get(productId) || 0) + 0.0001 < quantity);
            const nextStatus = hasIncident ? "Recibido con incidencia" : partial ? "Parcialmente recibido" : "Recibido";
            db.prepare("UPDATE purchase_orders SET status=?,updated_at=? WHERE id=?").run(nextStatus, now, purchaseOrderId);
          }
          if (incidents.length) db.prepare("INSERT INTO notes(title,content,priority,module,record_id,important,completed,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(`Incidencia en entrada · ${code}`, `La entrada ${code} de ${counterpartyType.toLowerCase()} ${client?.name || supplier?.name || "sin nombre"} tiene ${incidents.length} incidencia${incidents.length === 1 ? "" : "s"}. Revisa las diferencias, productos equivocados o daños y sus fotografías desde Entradas.`, "Alta", "Entradas", receiptId, 1, 0, actor, now, now);
          recordAudit(actor, "POST", `goods_receipts/${receiptId}`, "Recepción de mercancía", JSON.stringify({ receipt_id: receiptId, code, counterparty_type: counterpartyType, supplier_id: supplierId || null, client_id: clientId || null, warehouse_id: warehouseId, purchase_order_id: purchaseOrderId, purchase_invoice_id: purchaseInvoiceId, stock_applied: stockApplied, validation_status: validationStatus, lines: lines.length, incidents: incidents.length, economic_difference: lines.reduce((sum, line) => sum + Number(line.economicDifference || 0), 0) }));
          if (!remoteMode) db.exec("COMMIT");
          invalidateRelatedReadCaches("goods_receipts");
          invalidateRelatedReadCaches("inventory_movements");
          invalidateReadCache("products");
          return send(res, 201, { id: receiptId, code, counterparty_type: counterpartyType, supplier_id: supplierId || null, client_id: clientId || null, counterparty_name: client?.name || supplier?.name, supplier_name: supplier?.name || null, client_name: client?.name || null, warehouse_id: warehouseId, status, validation_status: validationStatus, stock_applied: stockApplied, stock_added_quantity: stockAddedQuantity, stock_applied_at: stockAppliedAt, stock_applied_by: stockAppliedBy, validated_by: validatedBy, validated_at: validatedAt, purchase_invoice_id: purchaseInvoiceId, line_count: lines.length, incident_count: incidents.length, economic_difference: lines.reduce((sum, line) => sum + Number(line.economicDifference || 0), 0), received_by: String(d.received_by || actor), receipt_date: receiptDate, notes: String(d.notes || "").trim() });
        } catch (error) {
          if (!remoteMode) { try { db.exec("ROLLBACK"); } catch {} }
          return send(res, 500, { error: error?.message || "No se pudo registrar la entrada" });
        }
      }
      if (t === "audit_logs" && req.method === "GET") {
        const url = new URL(req.url, "http://local");
        const actorFilter = url.searchParams.get("actor") || "";
        const actionFilter = url.searchParams.get("action") || "";
        const resourceFilter = url.searchParams.get("resource") || "";
        const rows = db.prepare("SELECT * FROM audit_logs WHERE actor LIKE ? AND action LIKE ? AND resource LIKE ? ORDER BY id DESC LIMIT 500").all(`%${actorFilter}%`, `%${actionFilter}%`, `%${resourceFilter}%`);
        return send(res, 200, rows);
      }
      if (t === "trash") {
        if (req.method === "GET") {
          const url = new URL(req.url, "http://local");
          const tableFilter = url.searchParams.get("table") || "";
          const actorFilter = String(url.searchParams.get("actor") || "").toLowerCase();
          const searchFilter = String(url.searchParams.get("q") || "").toLowerCase();
          const labels = { products: "Productos", clients: "Clientes", orders: "Pedidos", invoices: "Facturas", delivery_notes: "Albaranes", shipments: "Envíos", users: "Usuarios", expenses: "Gastos y tickets", notes: "Notas", suppliers: "Proveedores", purchase_orders: "Compras", warehouses: "Almacenes", collection_points: "Lugares de recogida", inventory_movements: "Movimientos de stock", returns: "Devoluciones", payments: "Cobros", quotes: "Presupuestos", scheduled_tasks: "Tareas programadas", order_lines: "Líneas de pedidos", quote_lines: "Líneas de presupuestos", delivery_note_lines: "Líneas de albaranes", invoice_lines: "Líneas de facturas", purchase_order_lines: "Líneas de compras", audit_logs: "Historial" };
          const sources = Array.from(tables).filter((table) => hasColumn(table, "deleted") && (!tableFilter || table === tableFilter));
          const trashLabelColumns = { products: "name", clients: "name", orders: "code", invoices: "code", delivery_notes: "code", shipments: "code", users: "username", expenses: "code", notes: "title", suppliers: "name", purchase_orders: "code", warehouses: "name", collection_points: "name", inventory_movements: "reference", returns: "code", quotes: "code", scheduled_tasks: "title" };
          const trashQuery = sources.map((table) => {
            const labelColumn = trashLabelColumns[table];
            const labelExpression = labelColumn ? `COALESCE(${labelColumn},'')` : "''";
            const tableLabel = String(labels[table] || table).replaceAll("'", "''");
            return `SELECT id,'${table}' table_name,'${tableLabel}' table_label,${labelExpression} record_label,deleted_at,deleted_by,created_at FROM ${table} WHERE CAST(COALESCE(deleted,0) AS INTEGER)=1`;
          }).join(" UNION ALL ");
          const rows = db.prepare(trashQuery).all().map((row) => ({ id: Number(row.id), table: row.table_name, table_label: row.table_label, record_label: row.record_label || `Registro #${row.id}`, deleted_at: row.deleted_at, deleted_by: row.deleted_by, created_at: row.created_at, details: row }));
          return send(res, 200, rows.filter((row) => (!actorFilter || String(row.deleted_by || "").toLowerCase().includes(actorFilter)) && (!searchFilter || `${row.record_label} ${row.table_label} ${row.deleted_by || ""}`.toLowerCase().includes(searchFilter))).sort((a, b) => String(b.deleted_at || "").localeCompare(String(a.deleted_at || ""))));
        }
        if (req.method === "POST" && p[2] === "restore") {
          const d = await read(req);
          if (!tables.has(String(d.table)) || !d.id) return send(res, 400, { error: "Registro de papelera no válido" });
          const now = new Date().toISOString();
          db.prepare(`UPDATE ${d.table} SET deleted=0,deleted_at=NULL,deleted_by=NULL,updated_at=? WHERE id=?`).run(now, Number(d.id));
          recordAudit(actor, "POST", `trash/${d.table}/${d.id}`, "Recuperación", "Registro recuperado desde la papelera");
          return send(res, 200, { ok: true, id: Number(d.id), table: d.table, deleted: 0 });
        }
        if (req.method === "DELETE") {
          const admin = db.prepare("SELECT role FROM users WHERE username=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(actor);
          if (admin?.role !== "admin") return send(res, 403, { error: "Solo un administrador puede eliminar definitivamente" });
          const table = String(p[2] || ""), id = Number(p[3]);
          if (!tables.has(table) || !id) return send(res, 400, { error: "Registro de papelera no válido" });
          db.prepare(`DELETE FROM ${table} WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=1`).run(id);
          recordAudit(actor, "DELETE", `trash/${table}/${id}`, "Borrado definitivo", "Registro eliminado de forma permanente");
          return send(res, 200, { ok: true });
        }
      }
      if (t === "users") {
        if (req.method === "GET") {
          const includeDeleted = new URL(req.url, "http://local").searchParams.get("include_deleted") === "1";
          return send(res, 200, db.prepare(`SELECT id,username,role,must_change,permissions,deleted,deleted_at,deleted_by FROM users ${includeDeleted ? "" : "WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0"} ORDER BY id DESC`).all());
        }
        const d = await read(req);
        if (req.method === "POST") {
          if (!String(d.username || "").trim() || !String(d.password || "").trim()) return send(res, 400, { error: "El usuario y la contraseña son obligatorios" });
          const role = ["admin", "user", "comercial", "almacen", "repartidor"].includes(d.role) ? d.role : "user";
          const permissions = role === "admin" ? "*" : JSON.stringify(Array.isArray(d.permissions) ? d.permissions : []);
          const result = db.prepare("INSERT INTO users(username,password,role,must_change,permissions) VALUES(?,?,?,?,?)").run(String(d.username).trim(), String(d.password), role, 0, permissions);
          return send(res, 201, { id: Number(result.lastInsertRowid), username: String(d.username).trim(), role, must_change: 0, permissions });
        }
        if (req.method === "PUT") {
          const id = Number(p[2]);
          const existing = db.prepare("SELECT * FROM users WHERE id=?").get(id);
          if (!existing) return send(res, 404, { error: "Usuario no encontrado" });
          const role = ["admin", "user", "comercial", "almacen", "repartidor"].includes(d.role) ? d.role : "user";
          const permissions = role === "admin" ? "*" : JSON.stringify(Array.isArray(d.permissions) ? d.permissions : []);
          const password = String(d.password || "").trim() ? String(d.password) : existing.password;
          const deleted = d.deleted === undefined ? Number(existing.deleted || 0) : Number(d.deleted) ? 1 : 0;
          const now = new Date().toISOString();
          db.prepare("UPDATE users SET username=?,password=?,role=?,permissions=?,deleted=?,deleted_at=?,deleted_by=?,updated_at=? WHERE id=?").run(String(d.username || existing.username).trim(), password, role, permissions, deleted, deleted ? (existing.deleted_at || now) : null, deleted ? (d.deleted_by || actor) : null, now, id);
          return send(res, 200, { id, username: String(d.username || existing.username).trim(), role, must_change: existing.must_change, permissions, deleted });
        }
        if (req.method === "DELETE") {
          const id = Number(p[2]);
          const target = db.prepare("SELECT role FROM users WHERE id=?").get(id);
          if (!target) return send(res, 404, { error: "Usuario no encontrado" });
          if (target.role === "admin" && Number(db.prepare("SELECT COUNT(*) n FROM users WHERE role='admin'").get().n) <= 1) return send(res, 409, { error: "Debe quedar al menos un administrador" });
          const now = new Date().toISOString();
          db.prepare("UPDATE users SET deleted=1,deleted_at=?,deleted_by=?,updated_at=? WHERE id=?").run(now, actor, now, id);
          return send(res, 200, { ok: true, deleted: 1 });
        }
      }
      if (t === "stock" && req.method === "GET") {
        if (p[2] === "sales-comparison") {
          const url = new URL(req.url, "http://local");
          const from = String(url.searchParams.get("from") || "").slice(0, 10);
          const to = String(url.searchParams.get("to") || "").slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
            return send(res, 400, { error: "Selecciona un rango de fechas válido." });
          }
          const rows = db.prepare(`
            WITH historical_sales AS (
              SELECT ol.product_id, SUM(COALESCE(ol.quantity,0)) quantity_sold
              FROM order_lines ol
              JOIN orders o ON o.id=ol.order_id
              WHERE CAST(COALESCE(o.deleted,0) AS INTEGER)=0
                AND date(COALESCE(
                  (SELECT MAX(substr(s.delivered_at,1,10)) FROM shipments s WHERE s.order_id=o.id AND lower(trim(COALESCE(s.status,'')))='entregado' AND COALESCE(s.delivered_at,'')<>''),
                  NULLIF(substr(o.delivery_date,1,10),''), NULLIF(substr(o.shipping_date,1,10),''), substr(o.created_at,1,10)
                )) BETWEEN date(?) AND date(?)
                AND (lower(trim(COALESCE(o.status,''))) IN ('enviado','en reparto','entregado','facturado','cobrada','completado')
                  OR EXISTS (SELECT 1 FROM shipments s WHERE s.order_id=o.id AND lower(trim(COALESCE(s.status,'')))='entregado'))
              GROUP BY ol.product_id
              UNION ALL
              SELECT o.product_id, SUM(COALESCE(o.quantity,0)) quantity_sold
              FROM orders o
              WHERE o.product_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM order_lines ol WHERE ol.order_id=o.id)
                AND CAST(COALESCE(o.deleted,0) AS INTEGER)=0
                AND date(COALESCE(
                  (SELECT MAX(substr(s.delivered_at,1,10)) FROM shipments s WHERE s.order_id=o.id AND lower(trim(COALESCE(s.status,'')))='entregado' AND COALESCE(s.delivered_at,'')<>''),
                  NULLIF(substr(o.delivery_date,1,10),''), NULLIF(substr(o.shipping_date,1,10),''), substr(o.created_at,1,10)
                )) BETWEEN date(?) AND date(?)
                AND (lower(trim(COALESCE(o.status,''))) IN ('enviado','en reparto','entregado','facturado','cobrada','completado')
                  OR EXISTS (SELECT 1 FROM shipments s WHERE s.order_id=o.id AND lower(trim(COALESCE(s.status,'')))='entregado'))
              GROUP BY o.product_id
            ), sales_by_product AS (
              SELECT product_id, SUM(quantity_sold) quantity_sold FROM historical_sales GROUP BY product_id
            )
            SELECT p.id product_id, p.name product_name, COALESCE(p.sku,'') sku,
              COALESCE(p.unit,'unidad') unit, COALESCE(p.stock,0) stock,
              COALESCE(p.stock_reserved,0) stock_reserved,
              COALESCE(p.stock,0)-COALESCE(p.stock_reserved,0) available_stock,
              s.quantity_sold, s.quantity_sold target_stock,
              MAX(0,s.quantity_sold-(COALESCE(p.stock,0)-COALESCE(p.stock_reserved,0))) replenish_quantity
            FROM sales_by_product s JOIN products p ON p.id=s.product_id
            WHERE CAST(COALESCE(p.deleted,0) AS INTEGER)=0 AND s.quantity_sold>0
            ORDER BY replenish_quantity DESC, p.name
          `).all(from, to, from, to);
          return send(res, 200, { from, to, rows });
        }
        const stock = db
          .prepare(
            "SELECT p.id product_id,p.name product_name,COALESCE(p.sku,'') sku,COALESCE(p.unit,'unidad') unit,COALESCE(w.name,'Almacén general') warehouse_name,COALESCE(p.stock,0) stock,COALESCE(p.stock_reserved,0) stock_reserved,COALESCE(p.stock,0)-COALESCE(p.stock_reserved,0) available_stock,COALESCE(NULLIF(p.stock_min,0),p.min_stock,0) min_stock,CASE WHEN COALESCE(p.stock,0)-COALESCE(p.stock_reserved,0)<=0 THEN 'Sin stock' WHEN COALESCE(p.stock,0)-COALESCE(p.stock_reserved,0)<=COALESCE(NULLIF(p.stock_min,0),p.min_stock,0) THEN 'Crítico' ELSE 'Disponible' END stock_status FROM products p LEFT JOIN warehouses w ON w.id=COALESCE(p.warehouse_id,1) WHERE CAST(COALESCE(p.deleted,0) AS INTEGER)=0 ORDER BY p.name",
          )
          .all();
        return send(res, 200, stock);
      }
      if (t === "purchase_suggestions" && req.method === "GET") {
        const rows = db.prepare(`
          SELECT p.id product_id,p.name,COALESCE(p.sku,'') sku,
            COALESCE(p.stock,0) stock,COALESCE(p.stock_reserved,0) stock_reserved,
            COALESCE(NULLIF(p.stock_min,0),p.min_stock,0) stock_min,
            COALESCE(p.stock_target,COALESCE(p.min_stock,0)*2) stock_target,
            COALESCE(p.stock_safety,0) stock_safety,COALESCE(p.cost_price,0) cost_price,
            COALESCE(p.real_cost,COALESCE(p.cost_price,0)) real_cost,
            COALESCE(p.primary_supplier_id,(SELECT ps.supplier_id FROM product_suppliers ps WHERE ps.product_id=p.id AND CAST(COALESCE(ps.active,1) AS INTEGER)=1 ORDER BY CAST(COALESCE(ps.is_primary,0) AS INTEGER) DESC,ps.id LIMIT 1),0) primary_supplier_id,
            COALESCE(p.primary_supplier_id,(SELECT ps.supplier_id FROM product_suppliers ps WHERE ps.product_id=p.id AND CAST(COALESCE(ps.active,1) AS INTEGER)=1 ORDER BY CAST(COALESCE(ps.is_primary,0) AS INTEGER) DESC,ps.id LIMIT 1),0) supplier_id
          FROM products p WHERE CAST(COALESCE(p.deleted,0) AS INTEGER)=0
            AND (COALESCE(p.stock,0)-COALESCE(p.stock_reserved,0)) <= COALESCE(NULLIF(p.stock_min,0),p.min_stock,0)
          ORDER BY (COALESCE(p.stock,0)-COALESCE(p.stock_reserved,0)-COALESCE(NULLIF(p.stock_min,0),p.min_stock,0)) ASC,p.name`).all();
        const relatedQueries = [
          { sql: "SELECT id,name,lead_time_days,reliability_percent FROM suppliers WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(active,1)=1 ORDER BY name", args: [] },
          { sql: "SELECT product_id,supplier_id,unit_cost,transport_cost,minimum_order,rappel_percent FROM product_suppliers WHERE active=1", args: [] },
          { sql: "SELECT id,product_id FROM purchase_suggestions WHERE status='Pendiente de validar' ORDER BY id DESC", args: [] },
        ];
        const [suppliers, offers, pendingRows] = typeof db.batch === "function" ? db.batch(relatedQueries) : relatedQueries.map(({ sql }) => db.prepare(sql).all());
        const suppliersById = new Map(suppliers.map((supplier) => [Number(supplier.id), supplier]));
        const offersByProduct = new Map();
        offers.forEach((offer) => {
          const productOffers = offersByProduct.get(Number(offer.product_id)) || [];
          productOffers.push(offer);
          offersByProduct.set(Number(offer.product_id), productOffers);
        });
        const pendingSuggestions = new Map();
        pendingRows.forEach((suggestion) => {
          if (!pendingSuggestions.has(Number(suggestion.product_id))) pendingSuggestions.set(Number(suggestion.product_id), suggestion);
        });
        const createSuggestion = db.prepare("INSERT INTO purchase_suggestions(product_id,suggested_quantity,reason,status,created_at,updated_at) VALUES(?,?,?,?,?,?)");
        const result = rows.map((row) => {
          const available = Number(row.stock) - Number(row.stock_reserved);
          const target = Math.max(Number(row.stock_target || 0), Number(row.stock_safety || 0), Number(row.stock || 0));
          const quantity = Math.max(1, target - available);
          let suggestion = pendingSuggestions.get(Number(row.product_id));
          if (!suggestion) {
            const created = createSuggestion.run(row.product_id, quantity, `Stock disponible ${available} por debajo del mínimo ${row.stock_min || row.min_stock || 0}`, "Pendiente de validar", new Date().toISOString(), new Date().toISOString());
            suggestion = { id: Number(created.lastInsertRowid) };
            pendingSuggestions.set(Number(row.product_id), suggestion);
          }
          const defaultSupplier = suppliersById.get(Number(row.primary_supplier_id || row.supplier_id));
          const pricedComparisons = (offersByProduct.get(Number(row.product_id)) || []).map((offer) => ({ ...offer, supplier_name: suppliersById.get(Number(offer.supplier_id))?.name || `Proveedor #${offer.supplier_id}`, real_cost: Number(offer.unit_cost || 0) + Number(offer.transport_cost || 0) / Math.max(1, Number(offer.minimum_order || 1)) - (Number(offer.unit_cost || 0) * Number(offer.rappel_percent || 0) / 100), has_price: Number(offer.unit_cost || 0) > 0, source: "Precio registrado" }));
          if (defaultSupplier && !pricedComparisons.some((offer) => Number(offer.supplier_id) === Number(defaultSupplier.id))) {
            const defaultCost = Number(row.real_cost || row.cost_price || 0);
            pricedComparisons.push({ id: `primary-${row.product_id}-${defaultSupplier.id}`, supplier_id: defaultSupplier.id, supplier_name: defaultSupplier.name, real_cost: defaultCost > 0 ? defaultCost : null, lead_time_days: defaultSupplier.lead_time_days || 0, reliability_percent: defaultSupplier.reliability_percent || 0, has_price: defaultCost > 0, source: "Proveedor principal" });
          }
          const knownSupplierIds = new Set(pricedComparisons.map((offer) => Number(offer.supplier_id)));
          const candidateComparisons = suppliers.filter((supplier) => !knownSupplierIds.has(Number(supplier.id))).map((supplier) => ({ id: `candidate-${row.product_id}-${supplier.id}`, supplier_id: supplier.id, supplier_name: supplier.name, real_cost: null, lead_time_days: supplier.lead_time_days || 0, reliability_percent: supplier.reliability_percent || 0, has_price: false, source: "Sin precio registrado" }));
          const comparisons = [...pricedComparisons, ...candidateComparisons].sort((a, b) => (a.real_cost === null ? 1 : b.real_cost === null ? -1 : Number(a.real_cost) - Number(b.real_cost)) || String(a.supplier_name).localeCompare(String(b.supplier_name), "es"));
          const recommendedSupplier = pricedComparisons.filter((offer) => offer.has_price).sort((a, b) => Number(a.real_cost) - Number(b.real_cost))[0] || null;
          return { ...row, suggestion_id: suggestion.id, available_stock: available, suggested_quantity: quantity, reason: `Stock disponible ${available} por debajo del mínimo ${row.stock_min || row.min_stock || 0}`, recommended_supplier: recommendedSupplier, comparisons };
        });
        return send(res, 200, result);
      }
      if (t === "purchase_suggestions" && req.method === "PUT" && p[2]) {
        const d = await read(req);
        const now = new Date().toISOString();
        const status = d.status || "Pendiente de validar";
        db.prepare("UPDATE purchase_suggestions SET status=?,validated_by=?,validated_at=?,updated_at=? WHERE id=?").run(status, status === "Aprobada" ? actor : null, status === "Aprobada" ? now : null, now, Number(p[2]));
        return send(res, 200, { ok: true, id: Number(p[2]), status });
      }
      if (t === "billing" && req.method === "GET") {
        try { db.exec(`CREATE TABLE IF NOT EXISTS invoice_orders(id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id INTEGER NOT NULL,order_id INTEGER NOT NULL,UNIQUE(invoice_id,order_id),UNIQUE(order_id));`); } catch {}
        const params = new URL(req.url, "http://local").searchParams;
        // SQLite receives some boolean flags as text when data is restored or
        // imported. Cast the logical-delete flag before comparing it so that
        // active orders are not hidden from the billing selector.
        const clauses = ["CAST(COALESCE(o.deleted,0) AS INTEGER)=0"];
        const args = [];
        if (params.get("from")) { clauses.push("date(COALESCE(o.delivery_date,o.created_at)) >= date(?)"); args.push(params.get("from")); }
        if (params.get("to")) { clauses.push("date(COALESCE(o.delivery_date,o.created_at)) <= date(?)"); args.push(params.get("to")); }
        if (params.get("client_id")) { clauses.push("o.client_id=?"); args.push(Number(params.get("client_id"))); }
        const rows = db.prepare(`SELECT o.id,o.code,o.client_id,o.status,o.amount,o.created_at,o.delivery_date,o.shipping_date,c.name client_name,CASE WHEN o.status='Facturado' OR EXISTS(SELECT 1 FROM invoice_orders io JOIN invoices i ON i.id=io.invoice_id WHERE io.order_id=o.id AND COALESCE(i.status,'')<>'Anulada' AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0) OR EXISTS(SELECT 1 FROM invoices i WHERE i.order_id=o.id AND COALESCE(i.status,'')<>'Anulada' AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0) THEN 1 ELSE 0 END billed,CASE WHEN o.status='Facturado' OR EXISTS(SELECT 1 FROM invoice_orders io JOIN invoices i ON i.id=io.invoice_id WHERE io.order_id=o.id AND COALESCE(i.status,'')<>'Anulada' AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0) OR EXISTS(SELECT 1 FROM invoices i WHERE i.order_id=o.id AND COALESCE(i.status,'')<>'Anulada' AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0) THEN 'Facturado' ELSE 'Sin facturar' END billing_status FROM orders o LEFT JOIN clients c ON c.id=o.client_id WHERE ${clauses.join(" AND ")} ORDER BY date(COALESCE(o.delivery_date,o.created_at)) DESC,o.id DESC`).all(...args);
        return send(res, 200, rows);
      }
      if (t === "billing" && req.method === "POST") {
        try { db.exec(`CREATE TABLE IF NOT EXISTS invoice_orders(id INTEGER PRIMARY KEY AUTOINCREMENT,invoice_id INTEGER NOT NULL,order_id INTEGER NOT NULL,UNIQUE(invoice_id,order_id),UNIQUE(order_id));`); } catch {}
        const d = await read(req);
        const ids = Array.from(new Set((Array.isArray(d.order_ids) ? d.order_ids : []).map(Number).filter(Number.isInteger)));
        if (!ids.length) return send(res, 400, { error: "Selecciona al menos un pedido" });
        const marks = ids.map(() => "?").join(",");
        const orders = db.prepare(`SELECT o.*,c.name client_name FROM orders o LEFT JOIN clients c ON c.id=o.client_id WHERE o.id IN (${marks}) AND CAST(COALESCE(o.deleted,0) AS INTEGER)=0`).all(...ids);
        if (orders.length !== ids.length) return send(res, 400, { error: "Uno de los pedidos ya no está disponible" });
        const clients = new Set(orders.map((row) => Number(row.client_id || 0)));
        if (clients.size !== 1) return send(res, 400, { error: "Solo se pueden agrupar pedidos del mismo cliente" });
        const billed = db.prepare(`SELECT o.id order_id,COALESCE(i.code,'Factura existente') code FROM orders o LEFT JOIN invoice_orders io ON io.order_id=o.id LEFT JOIN invoices i ON i.id=io.invoice_id AND COALESCE(i.status,'')<>'Anulada' AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0 WHERE o.id IN (${marks}) AND (o.status='Facturado' OR i.id IS NOT NULL OR EXISTS(SELECT 1 FROM invoices bi WHERE bi.order_id=o.id AND COALESCE(bi.status,'')<>'Anulada' AND CAST(COALESCE(bi.deleted,0) AS INTEGER)=0))`).all(...ids);
        if (billed.length) return send(res, 409, { error: `Ya facturado: ${billed.map((row) => row.code).join(", ")}` });
        const total = orders.reduce((sum, row) => sum + Number(row.amount || 0), 0);
        const code = `FAC-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`;
        const snapshot = invoiceSnapshotData({ clientId: orders[0].client_id, orders });
        if (!remoteMode) db.exec("BEGIN");
        try {
          const created = db.prepare("INSERT INTO invoices(code,order_id,client_id,amount,status,issue_date,created_at,updated_at,client_name_snapshot,client_legal_name_snapshot,client_tax_id_snapshot,client_billing_address_snapshot,client_billing_city_snapshot,client_delivery_address_snapshot,client_delivery_city_snapshot,client_email_snapshot,client_phone_snapshot,equivalence_surcharge_enabled,customer_snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, ids[0], orders[0].client_id, total, "Pendiente", new Date().toISOString().slice(0, 10), new Date().toISOString(), new Date().toISOString(), snapshot.client_name_snapshot, snapshot.client_legal_name_snapshot, snapshot.client_tax_id_snapshot, snapshot.client_billing_address_snapshot, snapshot.client_billing_city_snapshot, snapshot.client_delivery_address_snapshot, snapshot.client_delivery_city_snapshot, snapshot.client_email_snapshot, snapshot.client_phone_snapshot, snapshot.equivalence_surcharge_enabled, snapshot.customer_snapshot_json);
          const invoiceId = Number(created.lastInsertRowid);
          const line = db.prepare("INSERT INTO invoice_lines(invoice_id,product_id,quantity,unit_price,discount,vat,amount) SELECT ?,product_id,quantity,unit_price,discount,vat,amount FROM order_lines WHERE order_id=?");
          const relation = db.prepare("INSERT INTO invoice_orders(invoice_id,order_id) VALUES(?,?)");
          for (const id of ids) {
            relation.run(invoiceId, id);
            line.run(invoiceId, id);
            const hasLines = db.prepare("SELECT 1 FROM order_lines WHERE order_id=? LIMIT 1").get(id);
            if (!hasLines) {
              const legacy = orders.find((row) => Number(row.id) === Number(id));
              if (legacy?.product_id && Number(legacy.quantity || 0) > 0) db.prepare("INSERT INTO invoice_lines(invoice_id,product_id,quantity,unit_price,discount,vat,amount) VALUES(?,?,?,?,?,?,?)").run(invoiceId, legacy.product_id, Number(legacy.quantity), Number(legacy.unit_price || 0), Number(legacy.discount || 0), Number(legacy.vat || 21), Number(legacy.amount || 0));
            }
            appendGtrInvoiceLine(invoiceId);
            db.prepare("UPDATE orders SET status='Facturado',updated_at=? WHERE id=?").run(new Date().toISOString(), id);
          }
          const taxTotals = recalculateInvoiceTax(invoiceId, actor);
          if (!remoteMode) db.exec("COMMIT");
          invalidateReadCache("invoice_lines");
          invalidateReadCache("orders");
          let pdf = null;
          try { pdf = await ensureInvoicePdf(invoiceId, actor); } catch (error) { pdf = { pdf_status: "Pendiente · PDF no generado", pdf_error: error?.message || "No se pudo generar el PDF" }; }
          return send(res, 201, { id: invoiceId, code, amount: Number(taxTotals?.total_amount ?? total), base_amount: Number(taxTotals?.base_amount ?? total), vat_amount: Number(taxTotals?.vat_amount || 0), equivalence_surcharge_amount: Number(taxTotals?.equivalence_surcharge_amount || 0), client_id: orders[0].client_id, order_ids: ids, status: "Pendiente", pdf_status: pdf.pdf_status, pdf_generated_at: pdf.pdf_generated_at || null, share_url: pdf.share_token ? invoiceShareUrl(req, pdf.share_token) : null, pdf_error: pdf.pdf_error || null });
        } catch (error) { if (!remoteMode) { try { db.exec("ROLLBACK"); } catch {} } return send(res, 500, { error: error?.message || "No se pudo crear la factura" }); }
      }
      if (
        t === "orders" &&
        req.method === "POST" &&
        (["convert-delivery", "convert-invoice"].includes(p[2]) || ["convert-delivery", "convert-invoice"].includes(p[3]))
      ) {
        const action = ["convert-delivery", "convert-invoice"].includes(p[2]) ? p[2] : p[3];
        const orderId = ["convert-delivery", "convert-invoice"].includes(p[2]) ? p[3] : p[2];
        const order = db.prepare("SELECT o.*,c.name client_name FROM orders o LEFT JOIN clients c ON c.id=o.client_id WHERE o.id=?").get(orderId);
        if (!order) return send(res, 404, { error: "Pedido no encontrado" });
        const delivery = action === "convert-delivery";
        if (delivery) {
          if (!Number(order.client_id) || !String(order.client_name || "").trim()) return send(res, 409, { error: "El pedido no tiene un cliente disponible; no se puede crear un albarán sin conservar su identidad" });
          const existingDelivery = db.prepare("SELECT id,code FROM delivery_notes WHERE order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 1").get(order.id);
          if (existingDelivery) return send(res, 200, { ...existingDelivery, order_id: order.id, client_id: order.client_id, idempotent: true });
        }
        if (!delivery) {
          const existingInvoice = db.prepare("SELECT i.code FROM invoices i LEFT JOIN invoice_orders io ON io.invoice_id=i.id AND io.order_id=? WHERE (i.order_id=? OR io.order_id=?) AND COALESCE(i.status,'')<>'Anulada' AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0 LIMIT 1").get(order.id, order.id, order.id);
          if (order.status === "Facturado" || existingInvoice) return send(res, 409, { error: `El pedido ${order.code} ya está facturado${existingInvoice?.code ? ` en ${existingInvoice.code}` : ""}` });
        }
        const table = delivery ? "delivery_notes" : "invoices";
        const code =
          (delivery ? "ALB" : "FAC") +
          "-" +
          new Date().getFullYear() +
          "-" +
          String(Date.now()).slice(-5);
        const fields = delivery
          ? "code,order_id,client_id,status,client_name_snapshot"
          : "code,order_id,client_id,amount,status,issue_date,created_at,updated_at,client_name_snapshot,client_legal_name_snapshot,client_tax_id_snapshot,client_billing_address_snapshot,client_billing_city_snapshot,client_delivery_address_snapshot,client_delivery_city_snapshot,client_email_snapshot,client_phone_snapshot,equivalence_surcharge_enabled,customer_snapshot_json";
        const invoiceSnapshot = delivery ? null : invoiceSnapshotData({ clientId: order.client_id, order });
        const now = new Date().toISOString();
        const values = delivery
          ? [code, order.id, order.client_id, "Pendiente", order.client_name]
          : [code, order.id, order.client_id, order.amount || 0, "Pendiente", now.slice(0, 10), now, now, invoiceSnapshot.client_name_snapshot, invoiceSnapshot.client_legal_name_snapshot, invoiceSnapshot.client_tax_id_snapshot, invoiceSnapshot.client_billing_address_snapshot, invoiceSnapshot.client_billing_city_snapshot, invoiceSnapshot.client_delivery_address_snapshot, invoiceSnapshot.client_delivery_city_snapshot, invoiceSnapshot.client_email_snapshot, invoiceSnapshot.client_phone_snapshot, invoiceSnapshot.equivalence_surcharge_enabled, invoiceSnapshot.customer_snapshot_json];
        const created = db
          .prepare(`INSERT INTO ${table} (${fields}) VALUES (${values.map(() => "?").join(",")})`)
          .run(...values);
        const newId = Number(created.lastInsertRowid);
        if (delivery)
          db.prepare(
            "INSERT INTO delivery_note_lines(delivery_note_id,product_id,quantity,product_name_snapshot) SELECT ?,ol.product_id,ol.quantity,COALESCE(NULLIF(TRIM(ol.product_name_snapshot),''),p.name) FROM order_lines ol LEFT JOIN products p ON p.id=ol.product_id WHERE ol.order_id=?",
          ).run(newId, order.id);
        else
          db.prepare(
            "INSERT INTO invoice_lines(invoice_id,product_id,quantity,unit_price,discount,vat,amount) SELECT ?,product_id,quantity,unit_price,discount,vat,amount FROM order_lines WHERE order_id=?",
          ).run(newId, order.id);
        if (delivery) appendGtrDeliveryLine(newId);
        else appendGtrInvoiceLine(newId);
        const taxTotals = delivery ? null : recalculateInvoiceTax(newId, actor);
        if (!delivery) db.prepare("INSERT INTO invoice_orders(invoice_id,order_id) VALUES(?,?)").run(newId, order.id);
        db.prepare("UPDATE orders SET status=? WHERE id=?").run(
          delivery ? "Preparado" : "Facturado",
          order.id,
        );
        invalidateReadCache(delivery ? "delivery_note_lines" : "invoice_lines");
        invalidateReadCache("orders");
        let pdf = null;
        try {
          pdf = delivery
            ? await ensureCommercialDocumentPdf("delivery", newId, actor)
            : await ensureInvoicePdf(newId, actor);
        } catch (error) {
          pdf = { pdf_status: "Pendiente · PDF no generado", pdf_error: error?.message || "No se pudo generar el PDF" };
        }
        return send(res, 201, {
          id: newId,
          code,
          order_id: order.id,
          client_id: order.client_id,
          amount: Number(taxTotals?.total_amount ?? order.amount ?? 0),
          base_amount: Number(taxTotals?.base_amount ?? order.amount ?? 0),
          vat_amount: Number(taxTotals?.vat_amount || 0),
          equivalence_surcharge_amount: Number(taxTotals?.equivalence_surcharge_amount || 0),
          status: "Pendiente",
          pdf_status: pdf?.pdf_status || null,
          pdf_generated_at: pdf?.pdf_generated_at || null,
          share_url: pdf?.share_token
            ? delivery ? documentShareUrl(req, "delivery", pdf.share_token) : invoiceShareUrl(req, pdf.share_token)
            : null,
          pdf_error: pdf?.pdf_error || null,
        });
      }
      if (t === "invoices" && req.method === "POST" && p[2] && p[3] === "annul-release-delivery-notes") {
        const invoiceId = Number(p[2]);
        const invoice = db.prepare("SELECT * FROM invoices WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(invoiceId);
        if (!invoice) return send(res, 404, { error: "Factura no encontrada" });
        const linkedOrders = [...new Set([
          Number(invoice.order_id || 0),
          ...db.prepare("SELECT order_id FROM invoice_orders WHERE invoice_id=?").all(invoiceId).map((row) => Number(row.order_id || 0)),
        ].filter((id) => id > 0))];
        const linkedNotes = db.prepare(`SELECT DISTINCT dn.id,dn.code FROM delivery_notes dn
          LEFT JOIN invoice_delivery_notes idn ON idn.delivery_note_id=dn.id
          WHERE CAST(COALESCE(dn.deleted,0) AS INTEGER)=0
            AND (idn.invoice_id=? OR dn.id=?${linkedOrders.length ? ` OR dn.order_id IN (${linkedOrders.map(() => "?").join(",")})` : ""})
          ORDER BY dn.id`).all(invoiceId, Number(invoice.delivery_note_id || 0), ...linkedOrders);
        if (!linkedNotes.length) return send(res, 409, { error: "Esta factura no tiene albaranes asociados que se puedan liberar." });
        if (String(invoice.status || "") !== "Anulada") {
          const activePayment = db.prepare("SELECT id FROM payments WHERE invoice_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(status,'Aplicado')<>'Anulado' AND voided_at IS NULL LIMIT 1").get(invoiceId);
          if (activePayment) return send(res, 409, { error: "Anula primero los cobros activos desde Cobros. Así se conserva el historial y el estado de la factura." });
          const now = new Date().toISOString();
          if (!remoteMode) db.exec("BEGIN");
          try {
            db.prepare("UPDATE invoices SET status='Anulada',updated_at=? WHERE id=?").run(now, invoiceId);
            syncOrderStatusFromInvoice(invoiceId);
            recordAudit(actor, "POST", `invoices/${invoiceId}/annul-release-delivery-notes`, "Anular factura y liberar albaranes", JSON.stringify({ invoice_id: invoiceId, invoice_code: invoice.code, delivery_notes: linkedNotes.map((note) => ({ id: Number(note.id), code: note.code })), order_ids: linkedOrders }));
            if (!remoteMode) db.exec("COMMIT");
          } catch (error) {
            if (!remoteMode) { try { db.exec("ROLLBACK"); } catch {} }
            throw error;
          }
        }
        invalidateRelatedReadCaches("invoices");
        invalidateReadCache("invoice_delivery_notes");
        invalidateReadCache("invoice_orders");
        invalidateReadCache("delivery_notes");
        invalidateReadCache("orders");
        return send(res, 200, { ok: true, id: invoiceId, code: invoice.code, status: "Anulada", released_delivery_notes: linkedNotes.map((note) => ({ id: Number(note.id), code: note.code })), already_annulled: String(invoice.status || "") === "Anulada" });
      }
      if (t === "delivery_notes" && req.method === "POST" && p[2] === "bulk-invoice") {
        const d = await read(req);
        const ids = [...new Set((Array.isArray(d.delivery_note_ids) ? d.delivery_note_ids : []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
        if (!ids.length) return send(res, 400, { error: "Selecciona al menos un albarán" });
        const marks = ids.map(() => "?").join(",");
        const notes = db.prepare(`SELECT dn.*,c.name client_name FROM delivery_notes dn LEFT JOIN clients c ON c.id=dn.client_id WHERE dn.id IN (${marks}) AND CAST(COALESCE(dn.deleted,0) AS INTEGER)=0 ORDER BY dn.id`).all(...ids);
        if (notes.length !== ids.length) return send(res, 400, { error: "Uno de los albaranes ya no está disponible" });
        const clients = new Set(notes.map((note) => Number(note.client_id || 0)));
        if (clients.size !== 1 || !Number(notes[0].client_id)) return send(res, 400, { error: "Solo se pueden agrupar albaranes de un mismo cliente" });
        const alreadyBilled = db.prepare(`SELECT dn.code,COALESCE(i.code,'Factura existente') invoice_code FROM delivery_notes dn LEFT JOIN invoices i ON CAST(COALESCE(i.deleted,0) AS INTEGER)=0 AND COALESCE(i.status,'')<>'Anulada' AND (i.delivery_note_id=dn.id OR EXISTS(SELECT 1 FROM invoice_delivery_notes idn WHERE idn.invoice_id=i.id AND idn.delivery_note_id=dn.id) OR (dn.order_id IS NOT NULL AND (i.order_id=dn.order_id OR EXISTS(SELECT 1 FROM invoice_orders io WHERE io.invoice_id=i.id AND io.order_id=dn.order_id)))) WHERE dn.id IN (${marks}) AND i.id IS NOT NULL`).all(...ids);
        if (alreadyBilled.length) return send(res, 409, { error: `Ya facturados: ${alreadyBilled.map((note) => `${note.code} (${note.invoice_code})`).join(", ")}` });
        const orderIds = [...new Set(notes.map((note) => Number(note.order_id || 0)).filter((id) => id > 0))];
        const orders = orderIds.length ? db.prepare(`SELECT * FROM orders WHERE id IN (${orderIds.map(() => "?").join(",")})`).all(...orderIds) : [];
        const orderById = new Map(orders.map((order) => [Number(order.id), order]));
        const invoiceOrderConflict = orderIds.length ? db.prepare(`SELECT io.order_id,i.code FROM invoice_orders io JOIN invoices i ON i.id=io.invoice_id WHERE io.order_id IN (${orderIds.map(() => "?").join(",")}) AND CAST(COALESCE(i.deleted,0) AS INTEGER)=0 AND COALESCE(i.status,'')<>'Anulada' LIMIT 1`).get(...orderIds) : null;
        if (invoiceOrderConflict) return send(res, 409, { error: `El pedido #${invoiceOrderConflict.order_id} ya pertenece a la factura ${invoiceOrderConflict.code}` });
        const snapshot = invoiceSnapshotData({ clientId: notes[0].client_id, order: orderById.get(Number(notes[0].order_id || 0)) || null });
        const code = `FAC-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`;
        const now = new Date().toISOString();
        if (!remoteMode) db.exec("BEGIN");
        try {
          const created = db.prepare("INSERT INTO invoices(code,order_id,delivery_note_id,client_id,amount,status,issue_date,created_at,updated_at,client_name_snapshot,client_legal_name_snapshot,client_tax_id_snapshot,client_billing_address_snapshot,client_billing_city_snapshot,client_delivery_address_snapshot,client_delivery_city_snapshot,client_email_snapshot,client_phone_snapshot,equivalence_surcharge_enabled,customer_snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(code, orderIds[0] || null, ids[0], notes[0].client_id, 0, "Pendiente", now.slice(0, 10), now, now, snapshot.client_name_snapshot, snapshot.client_legal_name_snapshot, snapshot.client_tax_id_snapshot, snapshot.client_billing_address_snapshot, snapshot.client_billing_city_snapshot, snapshot.client_delivery_address_snapshot, snapshot.client_delivery_city_snapshot, snapshot.client_email_snapshot, snapshot.client_phone_snapshot, snapshot.equivalence_surcharge_enabled, snapshot.customer_snapshot_json);
          const invoiceId = Number(created.lastInsertRowid);
          db.prepare("UPDATE invoices SET gtr_enabled=? WHERE id=?").run(notes.some((note) => Number(note.gtr_enabled ?? 1) !== 0) ? 1 : 0, invoiceId);
          const noteRelation = db.prepare("INSERT INTO invoice_delivery_notes(invoice_id,delivery_note_id) VALUES(?,?)");
          const invoiceLine = db.prepare("INSERT INTO invoice_lines(invoice_id,product_id,quantity,unit_price,discount,vat,amount,description,line_type,accounting_account) SELECT ?,d.product_id,d.quantity,COALESCE(d.unit_price,o.unit_price,0),COALESCE(o.discount,0),COALESCE(d.vat,o.vat,21),COALESCE(d.amount,d.quantity*COALESCE(d.unit_price,o.unit_price,0)),d.description,d.line_type,d.accounting_account FROM delivery_note_lines d LEFT JOIN delivery_notes dn ON dn.id=d.delivery_note_id LEFT JOIN order_lines o ON o.id=(SELECT ol.id FROM order_lines ol WHERE ol.order_id=dn.order_id AND ol.product_id=d.product_id ORDER BY ol.id LIMIT 1) WHERE d.delivery_note_id=? AND COALESCE(d.line_type,'')<>'GTR' AND COALESCE(d.product_id,0)<>COALESCE((SELECT id FROM products WHERE sku='GTR-SERVICIO' LIMIT 1),-1)");
          for (const note of notes) {
            noteRelation.run(invoiceId, Number(note.id));
            invoiceLine.run(invoiceId, Number(note.id));
          }
          if (orderIds.length) {
            const relation = db.prepare("INSERT INTO invoice_orders(invoice_id,order_id) VALUES(?,?)");
            for (const orderId of orderIds) {
              relation.run(invoiceId, orderId);
              db.prepare("UPDATE orders SET status='Facturado',updated_at=? WHERE id=?").run(now, orderId);
            }
          }
          const taxTotals = recalculateInvoiceTax(invoiceId, actor);
          if (!remoteMode) db.exec("COMMIT");
          invalidateReadCache("invoice_lines");
          invalidateReadCache("invoice_delivery_notes");
          invalidateReadCache("delivery_notes");
          invalidateReadCache("invoice_orders");
          invalidateReadCache("orders");
          let pdf = null;
          try { pdf = await ensureInvoicePdf(invoiceId, actor); } catch (error) { pdf = { pdf_status: "Pendiente · PDF no generado", pdf_error: error?.message || "No se pudo generar el PDF" }; }
          return send(res, 201, { id: invoiceId, code, client_id: notes[0].client_id, delivery_note_ids: ids, order_ids: orderIds, status: "Pendiente", amount: Number(taxTotals?.total_amount || 0), base_amount: Number(taxTotals?.base_amount || 0), vat_amount: Number(taxTotals?.vat_amount || 0), equivalence_surcharge_amount: Number(taxTotals?.equivalence_surcharge_amount || 0), pdf_status: pdf.pdf_status, pdf_generated_at: pdf.pdf_generated_at || null, share_url: pdf.share_token ? invoiceShareUrl(req, pdf.share_token) : null, pdf_error: pdf.pdf_error || null });
        } catch (error) { if (!remoteMode) { try { db.exec("ROLLBACK"); } catch {} } return send(res, 500, { error: error?.message || "No se pudo agrupar la factura" }); }
      }
      if (t === "delivery_notes" && req.method === "POST" && p[2] === "convert-invoice") {
        const delivery = db.prepare("SELECT * FROM delivery_notes WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(p[3]);
        if (!delivery) return send(res, 404, { error: "Albarán no encontrado" });
        const order = delivery.order_id
          ? db.prepare("SELECT * FROM orders WHERE id=?").get(delivery.order_id)
          : null;
        const existing = db.prepare(
          "SELECT id,code,status FROM invoices WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(status,'')<>'Anulada' AND (delivery_note_id=? OR EXISTS(SELECT 1 FROM invoice_delivery_notes idn WHERE idn.invoice_id=invoices.id AND idn.delivery_note_id=?) OR (order_id IS NOT NULL AND order_id=?) OR EXISTS(SELECT 1 FROM invoice_orders io WHERE io.invoice_id=invoices.id AND io.order_id=?)) LIMIT 1",
        ).get(delivery.id, delivery.id, delivery.order_id || 0, delivery.order_id || 0);
        if (existing) return send(res, 200, { ...existing, idempotent: true, delivery_note_id: delivery.id });
        const code = `FAC-${new Date().getFullYear()}-${String(Date.now()).slice(-5)}`;
        const snapshot = invoiceSnapshotData({ clientId: delivery.client_id, order });
        const created = db.prepare(
          "INSERT INTO invoices(code,order_id,delivery_note_id,client_id,amount,status,issue_date,created_at,updated_at,client_name_snapshot,client_legal_name_snapshot,client_tax_id_snapshot,client_billing_address_snapshot,client_billing_city_snapshot,client_delivery_address_snapshot,client_delivery_city_snapshot,client_email_snapshot,client_phone_snapshot,equivalence_surcharge_enabled,customer_snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ).run(code, delivery.order_id || null, delivery.id, delivery.client_id, order?.amount || 0, "Pendiente", new Date().toISOString().slice(0, 10), new Date().toISOString(), new Date().toISOString(), snapshot.client_name_snapshot, snapshot.client_legal_name_snapshot, snapshot.client_tax_id_snapshot, snapshot.client_billing_address_snapshot, snapshot.client_billing_city_snapshot, snapshot.client_delivery_address_snapshot, snapshot.client_delivery_city_snapshot, snapshot.client_email_snapshot, snapshot.client_phone_snapshot, snapshot.equivalence_surcharge_enabled, snapshot.customer_snapshot_json);
        const invoiceId = Number(created.lastInsertRowid);
        db.prepare("INSERT OR IGNORE INTO invoice_delivery_notes(invoice_id,delivery_note_id) VALUES(?,?)").run(invoiceId, Number(delivery.id));
        db.prepare("UPDATE invoices SET gtr_enabled=? WHERE id=?").run(Number(delivery.gtr_enabled ?? 1) !== 0 ? 1 : 0, invoiceId);
        db.prepare(
          "INSERT INTO invoice_lines(invoice_id,product_id,quantity,unit_price,discount,vat,amount,description,line_type,accounting_account) SELECT ?,d.product_id,d.quantity,COALESCE(d.unit_price,o.unit_price,0),COALESCE(o.discount,0),COALESCE(d.vat,o.vat,21),COALESCE(d.amount,o.amount,d.quantity*COALESCE(d.unit_price,o.unit_price,0)),d.description,d.line_type,d.accounting_account FROM delivery_note_lines d LEFT JOIN order_lines o ON o.order_id=? AND o.product_id=d.product_id WHERE d.delivery_note_id=?",
        ).run(invoiceId, delivery.order_id || 0, delivery.id);
        const taxTotals = recalculateInvoiceTax(invoiceId, actor);
        if (delivery.order_id) db.prepare("INSERT INTO invoice_orders(invoice_id,order_id) VALUES(?,?)").run(invoiceId, delivery.order_id);
        if (delivery.order_id) db.prepare("UPDATE orders SET status='Facturado',updated_at=? WHERE id=?").run(new Date().toISOString(), delivery.order_id);
        invalidateReadCache("invoice_lines");
        invalidateReadCache("invoice_delivery_notes");
        invalidateReadCache("delivery_notes");
        invalidateReadCache("orders");
        let pdf = null;
        try { pdf = await ensureInvoicePdf(invoiceId, actor); } catch (error) { pdf = { pdf_status: "Pendiente · PDF no generado", pdf_error: error?.message || "No se pudo generar el PDF" }; }
        return send(res, 201, { id: invoiceId, code, order_id: delivery.order_id || null, delivery_note_id: delivery.id, client_id: delivery.client_id, amount: Number(taxTotals?.total_amount ?? order?.amount ?? 0), base_amount: Number(taxTotals?.base_amount ?? order?.amount ?? 0), vat_amount: Number(taxTotals?.vat_amount || 0), equivalence_surcharge_amount: Number(taxTotals?.equivalence_surcharge_amount || 0), status: "Pendiente", pdf_status: pdf.pdf_status, pdf_generated_at: pdf.pdf_generated_at || null, share_url: pdf.share_token ? invoiceShareUrl(req, pdf.share_token) : null, pdf_error: pdf.pdf_error || null });
      }
      if (t === "summary" && req.method === "GET") {
        const query = new URL(req.url, "http://local").searchParams;
        const today = new Date().toISOString().slice(0, 10);
        const from = String(query.get("from") || today).slice(0, 10);
        const to = String(query.get("to") || from).slice(0, 10);
        const invoiceRange = "CAST(COALESCE(deleted,0) AS INTEGER)=0 AND DATE(COALESCE(issue_date,created_at)) BETWEEN ? AND ?";
        const orderRange = "CAST(COALESCE(deleted,0) AS INTEGER)=0 AND DATE(COALESCE(delivery_date,created_at)) BETWEEN ? AND ?";
        const activeProduct = "CAST(COALESCE(deleted,0) AS INTEGER)=0 AND CAST(COALESCE(active,1) AS INTEGER)=1 AND LOWER(COALESCE(product_status,'Activo')) NOT IN ('inactivo','baja','descatalogado')";
        const statements = [
          { sql: `SELECT orders.id,orders.code,orders.client_id,orders.status,orders.amount,orders.created_at,orders.updated_at,orders.delivery_date,orders.preparation_date,orders.shipping_date,orders.address,orders.collection_point_id,orders.urgent,orders.stock_alert,order_client.name AS client_name,order_client.city AS client_city FROM orders LEFT JOIN clients AS order_client ON order_client.id=orders.client_id WHERE CAST(COALESCE(orders.deleted,0) AS INTEGER)=0 ORDER BY orders.id DESC LIMIT 500` },
          { sql: `SELECT id,code,order_id,client_id,collection_point_id,status,expected_delivery_at,preparation_date,address,carrier,packages,incidents,notes FROM shipments WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 500` },
          { sql: `SELECT id,name,city,address,phone,email,active,external_code FROM clients WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 AND CAST(COALESCE(active,1) AS INTEGER)=1 ORDER BY id DESC` },
          { sql: `SELECT id,title,content,priority,module,record_id,important,completed,created_at,updated_at,created_by,resolution,resolved_at,resolved_by FROM notes WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 AND CAST(COALESCE(important,0) AS INTEGER)=1 AND CAST(COALESCE(completed,0) AS INTEGER)=0 ORDER BY id DESC LIMIT 6` },
          { sql: `SELECT COALESCE(SUM(amount),0) total FROM invoices WHERE ${invoiceRange} AND status NOT IN ('Anulada')`, args: [from, to] },
          { sql: `SELECT COUNT(*) total FROM orders WHERE ${orderRange} AND status NOT IN ('Entregado','Cancelado')`, args: [from, to] },
          { sql: `SELECT COALESCE(SUM(amount),0) total FROM invoices WHERE ${invoiceRange} AND status NOT IN ('Cobrada','Pagada','Anulada')`, args: [from, to] },
          { sql: `SELECT COUNT(*) total FROM products WHERE ${activeProduct} AND COALESCE(stock,0)<=COALESCE(NULLIF(stock_min,0),min_stock,0)` },
          { sql: `SELECT COUNT(*) total FROM products WHERE ${activeProduct}` },
          { sql: "SELECT COUNT(*) total FROM orders WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0" },
          { sql: "SELECT COUNT(*) total FROM invoices WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0" },
          { sql: "SELECT COUNT(*) total FROM delivery_notes WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0" },
          { sql: "SELECT COUNT(*) total FROM payments WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0" },
          { sql: "SELECT COUNT(*) total FROM suppliers WHERE CAST(COALESCE(deleted,0) AS INTEGER)=0 AND CAST(COALESCE(active,1) AS INTEGER)=1" },
          { sql: `SELECT o.id order_id,o.code order_code,o.client_id,c.name client_name,o.delivery_date,o.status,o.urgent FROM orders o LEFT JOIN clients c ON c.id=o.client_id LEFT JOIN shipments s ON s.order_id=o.id AND CAST(COALESCE(s.deleted,0) AS INTEGER)=0 WHERE CAST(COALESCE(o.deleted,0) AS INTEGER)=0 AND LOWER(COALESCE(o.code,'')) NOT GLOB '__test*' AND o.status NOT IN ('Entregado','Cancelado') AND (s.id IS NULL OR s.status IN ('Preparando','Preparado con incidencia')) ORDER BY CASE WHEN o.urgent=1 THEN 0 ELSE 1 END,o.delivery_date,o.id LIMIT 8` },
          { sql: `SELECT i.id invoice_id,i.code invoice_code,i.client_id,c.name client_name,i.amount,i.due_date,i.status FROM invoices i LEFT JOIN clients c ON c.id=i.client_id WHERE CAST(COALESCE(i.deleted,0) AS INTEGER)=0 AND COALESCE(i.status,'Pendiente') NOT IN ('Cobrada','Pagada','Anulada') AND date(COALESCE(i.due_date,i.issue_date,i.created_at)) < date(?) ORDER BY date(COALESCE(i.due_date,i.issue_date,i.created_at)) ASC,i.id ASC LIMIT 8`, args: [today] },
          { sql: `SELECT id,company_name,contact_name,email,created_at,status FROM web_registrations WHERE COALESCE(status,'Pendiente de validar')='Pendiente de validar' ORDER BY id DESC LIMIT 8` },
        ];
        const results = queryBatch(statements);
        const rowsAt = (index) => results[index] || [];
        const totalAt = (index) => Number(rowsAt(index)[0]?.total || 0);
        const orders = rowsAt(0);
        const shipments = rowsAt(1);
        const clients = rowsAt(2);
        const importantNotes = rowsAt(3);
        const alerts = [
          ...rowsAt(14).map((row) => ({ type: "preparation", severity: Number(row.urgent || 0) === 1 ? "critical" : "warning", title: Number(row.urgent || 0) === 1 ? "Pedido urgente sin cerrar" : "Preparación pendiente", detail: `${row.order_code || "Pedido"} · ${row.client_name || "Cliente sin asignar"}${row.delivery_date ? ` · entrega ${row.delivery_date}` : ""}`, module: "Pedidos", record_id: row.order_id, order_id: row.order_id, order_code: row.order_code })),
          ...rowsAt(15).map((row) => ({ type: "invoice", severity: "critical", title: "Factura vencida", detail: `${row.invoice_code || "Factura"} · ${row.client_name || "Cliente sin asignar"} · ${Number(row.amount || 0).toLocaleString("es-ES", { style: "currency", currency: "EUR" })}`, module: "Facturas", record_id: row.invoice_id })),
          ...rowsAt(16).map((row) => ({ type: "web-client", severity: "info", title: "Nuevo cliente web por revisar", detail: `${row.company_name} · ${row.contact_name || row.email}`, module: "Clientes", record_id: row.id })),
        ];
        return send(res, 200, {
          summary: {
            sales: totalAt(4),
            openOrders: totalAt(5),
            receivables: totalAt(6),
            criticalStock: totalAt(7),
            products: totalAt(8),
            clients: clients.length,
            orders: totalAt(9),
            invoices: totalAt(10),
            deliveryNotes: totalAt(11),
            payments: totalAt(12),
            suppliers: totalAt(13),
            reports: totalAt(9) + totalAt(10),
          },
          orders,
          shipments,
          clients,
          importantNotes,
          alerts,
        });
      }
      if (!tables.has(t))
        return send(res, 404, { error: "Recurso no encontrado" });
      if (["PUT", "DELETE"].includes(req.method) && (!p[2] || !Number.isInteger(Number(p[2]))))
        return send(res, 400, { error: "Falta un identificador válido" });
      if (req.method === "GET") {
        const query = new URL(req.url, "http://local").searchParams;
        const includeDeleted = query.get("include_deleted") === "1";
        const includeInactive = query.get("include_inactive") === "1";
        const isLookup = query.get("view") === "lookup";
        const lookupProfile = String(query.get("profile") || "").trim().toLowerCase();
        const isPublicCatalog = t === "products" && query.get("view") === "public";
        const dateFilter = String(query.get("date") || "").slice(0, 10);
        const preparationDateFilter = String(query.get("preparation_date") || "").slice(0, 10);
        const nextDateFilter = /^\d{4}-\d{2}-\d{2}$/.test(dateFilter)
          ? (() => { const next = new Date(`${dateFilter}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1); return next.toISOString().slice(0, 10); })()
          : "";
        const parsePageValue = (value, fallback) => {
          const parsed = Number.parseInt(String(value || ""), 10);
          return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
        };
        const limitValue = query.has("limit") ? Math.min(parsePageValue(query.get("limit"), 0), 5000) : null;
        const offsetValue = query.has("offset") ? parsePageValue(query.get("offset"), 0) : 0;
        const bypassReadCache = query.has("refresh") || query.get("cache") === "no-store";
        const cacheSafeQuery = [...query.keys()].every((key) => ["include_deleted", "include_inactive", "refresh", "cache"].includes(key));
        const canUseListCache = cacheSafeQuery && !isLookup && !isPublicCatalog && limitValue === null && offsetValue === 0;
        if (t === "purchase_orders" && p[2] === "pending-receipt") {
          return send(res, 200, getPendingPurchaseReceiptOrders());
        }
        if (p[2] && Number.isInteger(Number(p[2]))) {
          const source = t === "orders"
            ? `orders LEFT JOIN clients AS order_client ON order_client.id=orders.client_id ${ORDER_COLLECTION_JOIN}`
            : t === "shipments"
              ? `shipments LEFT JOIN orders AS shipment_order ON shipment_order.id=shipments.order_id`
              : t === "invoices"
                ? `invoices LEFT JOIN clients AS invoice_client ON invoice_client.id=invoices.client_id`
              : t === "payments"
                ? `payments LEFT JOIN invoices AS payment_invoice ON payment_invoice.id=payments.invoice_id LEFT JOIN clients AS payment_client ON payment_client.id=payment_invoice.client_id`
              : t;
          const selection = t === "orders"
            ? "orders.*,order_client.name AS client_name,order_client.city AS client_city,(SELECT dn.id FROM delivery_notes dn WHERE dn.order_id=orders.id AND CAST(COALESCE(dn.deleted,0) AS INTEGER)=0 ORDER BY dn.id DESC LIMIT 1) AS delivery_note_id,(SELECT dn.code FROM delivery_notes dn WHERE dn.order_id=orders.id AND CAST(COALESCE(dn.deleted,0) AS INTEGER)=0 ORDER BY dn.id DESC LIMIT 1) AS delivery_note_code,CASE WHEN orders.status='Facturado' OR EXISTS(SELECT 1 FROM invoice_orders io JOIN invoices bi ON bi.id=io.invoice_id WHERE io.order_id=orders.id AND COALESCE(bi.status,'')<>'Anulada' AND COALESCE(bi.deleted,0)=0) OR EXISTS(SELECT 1 FROM invoices bi WHERE bi.order_id=orders.id AND COALESCE(bi.status,'')<>'Anulada' AND COALESCE(bi.deleted,0)=0) THEN 'Facturado' ELSE 'Sin facturar' END AS billing_status" + ORDER_COLLECTION_FIELDS
            : t === "shipments"
              ? "shipments.*,(SELECT shipping_date FROM orders WHERE orders.id=shipments.order_id) AS shipping_date"
              : t === "invoices"
                ? "invoices.*,COALESCE(NULLIF(TRIM(invoices.client_name_snapshot),''),invoice_client.name) AS client_name,COALESCE(NULLIF(TRIM(invoices.client_legal_name_snapshot),''),invoice_client.legal_name) AS client_legal_name,COALESCE(NULLIF(TRIM(invoices.client_tax_id_snapshot),''),invoice_client.tax_id) AS client_tax_id,COALESCE(NULLIF(TRIM(invoices.client_billing_address_snapshot),''),NULLIF(TRIM(invoice_client.billing_address),''),invoice_client.address) AS client_address,COALESCE(NULLIF(TRIM(invoices.client_billing_city_snapshot),''),NULLIF(TRIM(invoice_client.billing_city),''),invoice_client.city) AS client_city,COALESCE(NULLIF(TRIM(invoices.client_email_snapshot),''),invoice_client.email) AS client_email,COALESCE(NULLIF(TRIM(invoices.client_phone_snapshot),''),invoice_client.phone) AS client_phone"
              : t === "payments"
                ? "payments.*,payment_invoice.code AS invoice_code,COALESCE(NULLIF(TRIM(payment_invoice.client_name_snapshot),''),payment_client.name) AS invoice_client_name"
              : p[2] ? "*" : listSelectFor(t);
          const tableReference = t === "orders" ? "orders" : t === "shipments" ? "shipments" : t === "invoices" ? "invoices" : t === "payments" ? "payments" : t;
          const deletedClause = includeDeleted || !hasColumn(tableReference, "deleted") ? "" : ` AND CAST(COALESCE(${tableReference}.deleted,0) AS INTEGER)=0`;
          const row = db.prepare(`SELECT ${selection} FROM ${source} WHERE ${tableReference}.id=?${deletedClause}`).get(Number(p[2]));
          if (!row) return send(res, 404, { error: "Registro no encontrado" });
          return send(res, 200, t === "shipments" ? attachShipmentTrackingToken(row) : t === "order_lines" ? attachOrderLineLots(row) : t === "purchase_orders" ? enrichPurchaseOrder(row) : row);
        }
        if (t === "purchase_orders" && !isLookup && !includeDeleted && limitValue === null && offsetValue === 0) {
          return send(res, 200, getPurchaseOrderRows());
        }
        const cached = !bypassReadCache && canUseListCache
          ? cachedRows(t, includeDeleted, includeInactive)
          : null;
        if (cached) return send(res, 200, t === "shipments" ? cached.map(attachShipmentTrackingToken) : t === "order_lines" ? attachOrderLineLotsBatch(cached) : cached);
        const source = t === "orders"
          ? `orders LEFT JOIN clients AS order_client ON order_client.id=orders.client_id ${ORDER_COLLECTION_JOIN}`
          : t === "shipments"
            ? `shipments LEFT JOIN orders AS shipment_order ON shipment_order.id=shipments.order_id`
            : t === "invoices"
              ? `invoices LEFT JOIN clients AS invoice_client ON invoice_client.id=invoices.client_id`
              : t === "payments"
                ? `payments LEFT JOIN invoices AS payment_invoice ON payment_invoice.id=payments.invoice_id LEFT JOIN clients AS payment_client ON payment_client.id=payment_invoice.client_id`
            : t;
        const selection = isPublicCatalog
          ? "products.id,products.name,products.family,products.category,products.subfamily,products.brand,products.format,products.sku,products.description,products.photo_url,products.photo_thumbnail_url,products.photo_web_url"
          : isLookup
          ? lookupSelectFor(t, lookupProfile)
          : t === "orders"
            ? "orders.*,order_client.name AS client_name,order_client.city AS client_city,(SELECT dn.id FROM delivery_notes dn WHERE dn.order_id=orders.id AND CAST(COALESCE(dn.deleted,0) AS INTEGER)=0 ORDER BY dn.id DESC LIMIT 1) AS delivery_note_id,(SELECT dn.code FROM delivery_notes dn WHERE dn.order_id=orders.id AND CAST(COALESCE(dn.deleted,0) AS INTEGER)=0 ORDER BY dn.id DESC LIMIT 1) AS delivery_note_code,CASE WHEN orders.status='Facturado' OR EXISTS(SELECT 1 FROM invoice_orders io JOIN invoices bi ON bi.id=io.invoice_id WHERE io.order_id=orders.id AND COALESCE(bi.status,'')<>'Anulada' AND COALESCE(bi.deleted,0)=0) OR EXISTS(SELECT 1 FROM invoices bi WHERE bi.order_id=orders.id AND COALESCE(bi.status,'')<>'Anulada' AND COALESCE(bi.deleted,0)=0) THEN 'Facturado' ELSE 'Sin facturar' END AS billing_status" + ORDER_COLLECTION_FIELDS
          : t === "shipments"
              ? "shipments.*,(SELECT shipping_date FROM orders WHERE orders.id=shipments.order_id) AS shipping_date"
            : t === "invoices"
              ? "invoices.*,COALESCE(NULLIF(TRIM(invoices.client_name_snapshot),''),invoice_client.name) AS client_name,COALESCE(NULLIF(TRIM(invoices.client_legal_name_snapshot),''),invoice_client.legal_name) AS client_legal_name,COALESCE(NULLIF(TRIM(invoices.client_tax_id_snapshot),''),invoice_client.tax_id) AS client_tax_id,COALESCE(NULLIF(TRIM(invoices.client_billing_address_snapshot),''),NULLIF(TRIM(invoice_client.billing_address),''),invoice_client.address) AS client_address,COALESCE(NULLIF(TRIM(invoices.client_billing_city_snapshot),''),NULLIF(TRIM(invoice_client.billing_city),''),invoice_client.city) AS client_city,COALESCE(NULLIF(TRIM(invoices.client_email_snapshot),''),invoice_client.email) AS client_email,COALESCE(NULLIF(TRIM(invoices.client_phone_snapshot),''),invoice_client.phone) AS client_phone"
            : t === "payments"
              ? "payments.*,payment_invoice.code AS invoice_code,COALESCE(NULLIF(TRIM(payment_invoice.client_name_snapshot),''),payment_client.name) AS invoice_client_name"
            : t === "clients"
              ? `clients.*,
                (SELECT COUNT(*)
                 FROM invoices pending_invoice
                 WHERE pending_invoice.client_id=clients.id
                   AND CAST(COALESCE(pending_invoice.deleted,0) AS INTEGER)=0
                   AND COALESCE(pending_invoice.status,'Pendiente') NOT IN ('Cobrada','Pagada','Anulada','Proforma')
                   AND COALESCE(pending_invoice.amount,0)-COALESCE((SELECT SUM(payment.amount) FROM payments payment WHERE payment.invoice_id=pending_invoice.id AND CAST(COALESCE(payment.deleted,0) AS INTEGER)=0 AND COALESCE(payment.status,'Aplicado')<>'Anulado' AND payment.voided_at IS NULL),0)>0) AS pending_invoice_count,
                (SELECT COALESCE(SUM(CASE WHEN COALESCE(pending_invoice.amount,0)-COALESCE((SELECT SUM(payment.amount) FROM payments payment WHERE payment.invoice_id=pending_invoice.id AND CAST(COALESCE(payment.deleted,0) AS INTEGER)=0 AND COALESCE(payment.status,'Aplicado')<>'Anulado' AND payment.voided_at IS NULL),0)>0 THEN COALESCE(pending_invoice.amount,0)-COALESCE((SELECT SUM(payment.amount) FROM payments payment WHERE payment.invoice_id=pending_invoice.id AND CAST(COALESCE(payment.deleted,0) AS INTEGER)=0 AND COALESCE(payment.status,'Aplicado')<>'Anulado' AND payment.voided_at IS NULL),0) ELSE 0 END),0)
                 FROM invoices pending_invoice
                 WHERE pending_invoice.client_id=clients.id
                   AND CAST(COALESCE(pending_invoice.deleted,0) AS INTEGER)=0
                   AND COALESCE(pending_invoice.status,'Pendiente') NOT IN ('Cobrada','Pagada','Anulada','Proforma')) AS pending_invoice_total`
            : listSelectFor(t);
        const filters = [];
        const filterParams = [];
        if (!includeDeleted && hasColumn(t, "deleted")) filters.push(`CAST(COALESCE(${t === "orders" ? "orders" : t}.deleted,0) AS INTEGER)=0`);
        if (t === "shipments" && /^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
          filters.push("CAST(COALESCE(shipments.deleted,0) AS INTEGER)=0", "COALESCE(shipments.status,'')<>'Cancelado'", "COALESCE(shipment_order.status,'')<>'Cancelado'", "((shipments.expected_delivery_at>=? AND shipments.expected_delivery_at<?) OR (shipments.expected_delivery_at IS NULL AND substr(COALESCE(shipment_order.shipping_date,shipment_order.delivery_date,shipment_order.preparation_date),1,10)=?))");
          filterParams.push(dateFilter, nextDateFilter, dateFilter);
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(preparationDateFilter) && ["shipments", "orders"].includes(t)) {
          const preparationDateExpression = t === "shipments"
            ? "substr(COALESCE(shipments.preparation_date,shipment_order.preparation_date,shipment_order.shipping_date,shipment_order.delivery_date),1,10)"
            : "substr(COALESCE(orders.preparation_date,orders.shipping_date,orders.delivery_date),1,10)";
          filters.push(`${preparationDateExpression}=?`);
          filterParams.push(preparationDateFilter);
        }
        const requestedIds = String(query.get("ids") || "").split(",").map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0);
        if (query.has("ids") && ["clients", "collection_points", "products", "orders", "shipments", "invoices"].includes(t)) {
          const tableReference = t === "orders" ? "orders" : t === "shipments" ? "shipments" : t === "invoices" ? "invoices" : t;
          if (requestedIds.length) {
            filters.push(`${tableReference}.id IN (${requestedIds.map(() => "?").join(",")})`);
            filterParams.push(...requestedIds);
          } else filters.push("1=0");
        }
        const requestedOrderIds = String(query.get("order_ids") || "").split(",").map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0);
        if (query.has("order_ids") && ["order_lines", "invoices"].includes(t)) {
          if (requestedOrderIds.length) {
            filters.push(`${t}.order_id IN (${requestedOrderIds.map(() => "?").join(",")})`);
            filterParams.push(...requestedOrderIds);
          } else filters.push("1=0");
        }
        const searchValue = String(query.get("search") || "").trim().toLocaleLowerCase();
        if (searchValue && ["clients", "orders"].includes(t)) {
          const searchTerm = `%${searchValue}%`;
          if (t === "clients") {
            filters.push("(LOWER(COALESCE(clients.name,'')) LIKE ? OR LOWER(COALESCE(clients.external_code,'')) LIKE ? OR LOWER(COALESCE(clients.address,'')) LIKE ? OR LOWER(COALESCE(clients.city,'')) LIKE ?)");
            filterParams.push(searchTerm, searchTerm, searchTerm, searchTerm);
          } else {
            filters.push("(LOWER(COALESCE(orders.code,'')) LIKE ? OR CAST(orders.id AS TEXT) LIKE ? OR LOWER(COALESCE(order_client.name,'')) LIKE ? OR LOWER(COALESCE(order_client.city,'')) LIKE ?)");
            filterParams.push(searchTerm, searchTerm, searchTerm, searchTerm);
          }
        }
        if (isPublicCatalog) {
          filters.push("CAST(COALESCE(products.active,1) AS INTEGER)=1", "LOWER(COALESCE(products.product_status,'Activo')) NOT IN ('inactivo','baja','descatalogado')", "TRIM(COALESCE(products.name,''))<>''", "LOWER(products.name) NOT GLOB '__test*'", "LOWER(products.name) NOT GLOB '__dbg*'", "LOWER(products.name) NOT GLOB '__debug*'", "LOWER(products.name) NOT GLOB 'demo*'");
        } else if (!includeInactive && ["suppliers", "clients", "products"].includes(t)) {
          filters.push(t === "products"
            ? `CAST(COALESCE(products.active,1) AS INTEGER)=1 AND LOWER(COALESCE(products.product_status,'Activo')) NOT IN ('inactivo','baja','descatalogado')`
            : `CAST(COALESCE(${t}.active,1) AS INTEGER)=1`);
        }
        const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
        const pagination = limitValue === null ? "" : ` LIMIT ${limitValue} OFFSET ${offsetValue}`;
        const orderBy = isPublicCatalog
          ? "CASE WHEN TRIM(COALESCE(products.photo_web_url,''))<>'' THEN 0 ELSE 1 END, products.id DESC"
          : `${t === "orders" ? "orders.id" : t === "shipments" ? "shipments.id" : t === "invoices" ? "invoices.id" : t === "payments" ? "payments.id" : "id"} DESC`;
        const rows = db.prepare(`SELECT ${selection} FROM ${source} ${where} ORDER BY ${orderBy}${pagination}`).all(...filterParams);
        const responseRows = t === "shipments"
          ? rows.map(attachShipmentTrackingToken)
          : t === "order_lines"
            ? attachOrderLineLotsBatch(rows)
            : rows;
        return send(
          res,
          200,
          canUseListCache
            ? storeRows(t, includeDeleted, includeInactive, responseRows)
            : responseRows,
        );
      }
      const d = await read(req);
      const incomingLotAllocations = Array.isArray(d.lot_allocations) ? d.lot_allocations : null;
      delete d.lot_allocations;
      let pendingProductPhoto = null;
      if (t === "products" && cloudinaryReady() && String(d.photo_data || "").startsWith("data:image/")) {
        pendingProductPhoto = String(d.photo_data);
        delete d.photo_data;
      }
      const reopenPreparation = Boolean(d.reopen_preparation);
      const updateClientAddress = Boolean(d.update_client_address);
      // El pedido no tiene columnas propias para la franja de recepción:
      // se guarda en su envío vinculado. Se extraen antes del UPDATE genérico
      // de orders para que la edición operativa pueda enviarlas en una sola
      // petición sin intentar crear columnas inexistentes en orders.
      const orderDeliveryWindowStart = t === "orders" ? d.delivery_window_start : undefined;
      const orderDeliveryWindowEnd = t === "orders" ? d.delivery_window_end : undefined;
      if (t === "orders") {
        delete d.delivery_window_start;
        delete d.delivery_window_end;
      }
      delete d.reopen_preparation;
      delete d.update_client_address;
      if (req.method === "POST") {
        if (t === "invoice_lines" && d.invoice_id) {
          const invoice = db.prepare("SELECT status FROM invoices WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(d.invoice_id));
          if (String(invoice?.status || "") === "Anulada") return send(res, 409, { error: "No se pueden modificar líneas de una factura anulada. Crea una factura nueva desde los albaranes liberados." });
        }
        if (t === "order_lines" && d.order_id) {
          const parentOrder = db.prepare("SELECT status FROM orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(d.order_id));
          if (!parentOrder) return send(res, 404, { error: "Pedido no encontrado" });
          if (["Enviado", "En reparto", "Entregado", "Cancelado"].includes(String(parentOrder.status || ""))) return send(res, 409, { error: "No se pueden añadir líneas a un pedido enviado o cerrado" });
          const product = db.prepare("SELECT * FROM products WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(d.product_id));
          if (!product) return send(res, 400, { error: "Producto no encontrado" });
          const marginError = validateOrderLineMargin(d, product);
          if (marginError) return send(res, 422, { error: marginError, minimum_sale_price: minimumSalePrice(product), min_margin_percent: Number(product.min_margin_percent || 0) });
        }
        if (["products", "clients", "suppliers", "warehouses"].includes(t) && !String(d.name || "").trim()) {
          return send(res, 400, { error: "El nombre es obligatorio" });
        }
        if (["orders", "quotes", "invoices", "returns"].includes(t) && !String(d.code || "").trim()) {
          return send(res, 400, { error: "El código es obligatorio" });
        }
        if (t === "products" && String(d.sku || "").trim()) {
          const duplicate = db.prepare("SELECT id FROM products WHERE LOWER(TRIM(COALESCE(sku,'')))=LOWER(TRIM(?)) AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(String(d.sku));
          if (duplicate) return send(res, 409, { error: "Ya existe un producto con ese SKU" });
        }
        invalidateRelatedReadCaches(t);
        const now = new Date().toISOString();
        if (t === "orders") {
          const client = d.client_id
            ? db.prepare("SELECT weekly_closed_day FROM clients WHERE id=?").get(Number(d.client_id))
            : null;
          const defaultOrderDate = nextOrderWorkingDate(client?.weekly_closed_day);
          d.preparation_date = d.preparation_date || defaultOrderDate;
          d.shipping_date = d.shipping_date || defaultOrderDate;
          // Mantiene la fecha de reparto en el pedido para listados, documentos
          // y el envío vinculado; usa la fecha de salida como valor compatible.
          d.delivery_date = d.delivery_date || d.shipping_date;
        }
        if (t === "delivery_notes") {
          const orderId = Number(d.order_id || 0);
          const order = orderId ? db.prepare("SELECT id,client_id FROM orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(orderId) : null;
          if (orderId && !order) return send(res, 400, { error: "El pedido del albarán no existe" });
          const clientId = Number(d.client_id || order?.client_id || 0);
          const client = clientId ? db.prepare("SELECT id,name FROM clients WHERE id=?").get(clientId) : null;
          if (clientId && !client) return send(res, 400, { error: "El cliente del albarán no existe" });
          if (order?.client_id && clientId && Number(order.client_id) !== clientId) return send(res, 400, { error: "El cliente del albarán no corresponde al pedido" });
          if (!client) return send(res, 400, { error: "Selecciona un cliente para el albarán" });
          d.client_id = clientId;
          d.client_name_snapshot = client.name;
        }
        if (t === "shipments") {
          const orderId = Number(d.order_id || 0);
          const order = orderId ? db.prepare("SELECT id,client_id FROM orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(orderId) : null;
          if (orderId && !order) return send(res, 400, { error: "El pedido del envío no existe" });
          const clientId = Number(d.client_id || order?.client_id || 0);
          const client = clientId ? db.prepare("SELECT id,name FROM clients WHERE id=?").get(clientId) : null;
          if (clientId && !client) return send(res, 400, { error: "El cliente del envío no existe" });
          if (order?.client_id && clientId && Number(order.client_id) !== clientId) return send(res, 400, { error: "El cliente del envío no corresponde al pedido" });
          if (!client) return send(res, 400, { error: "Selecciona un cliente para el envío" });
          d.client_id = clientId || null;
          d.client_name_snapshot = client?.name || null;
        }
        if (t === "scheduled_tasks") {
          const title = String(d.title || "").trim();
          const actionText = String(d.action_text || "").trim();
          const scheduleType = String(d.schedule_type || "Unica");
          const recurrence = String(d.recurrence || "").trim();
          if (!title || !actionText) return send(res, 400, { error: "Indica el título y la acción de la tarea" });
          const duplicate = db.prepare("SELECT id FROM scheduled_tasks WHERE LOWER(TRIM(title))=LOWER(TRIM(?)) AND LOWER(TRIM(action_text))=LOWER(TRIM(?)) AND schedule_type=? AND COALESCE(recurrence,'')=COALESCE(?, '') AND status='Activa' LIMIT 1").get(title, actionText, scheduleType, recurrence);
          if (duplicate) return send(res, 409, { error: "Ya existe una tarea activa con la misma acción y programación", duplicate_id: duplicate.id });
          d.title = title;
          d.action_text = actionText;
          d.schedule_type = scheduleType;
          d.recurrence = recurrence;
          d.status = d.status || "Activa";
        }
        if (d.created_at === undefined) d.created_at = now;
        if (d.updated_at === undefined) d.updated_at = now;
        if (t === "orders" && !d.created_by) d.created_by = actor;
        if (t === "notes" && !d.created_by) d.created_by = actor;
        let orderLines = null;
        let purchaseOrderLines = null;
        let stockShortages = [];
        let stockAlerts = [];
        if (t === "orders" && Array.isArray(d.lines) && d.lines.length) {
          orderLines = d.lines.map((line) => ({
            product_id: Number(line.product_id),
            quantity: Number(line.quantity || 0),
            quantity_requested: Number(line.quantity_requested || line.quantity || 0),
            quantity_unit: String(line.quantity_unit || "unidad"),
            units_factor: Number(line.units_factor || 1),
            unit_price: Number(line.unit_price || 0),
            discount: Number(line.discount || 0),
            vat: Number(line.vat || 21),
            amount: Number(line.amount || (Number(line.quantity || 0) * Number(line.unit_price || 0))),
          })).filter((line) => line.product_id && line.quantity > 0);
          for (const line of orderLines) {
            const product = db.prepare("SELECT *,COALESCE(stock_reserved,0) stock_reserved FROM products WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(line.product_id);
            if (!product) return send(res, 400, { error: "Producto no encontrado" });
            const marginError = validateOrderLineMargin(line, product);
            if (marginError) return send(res, 422, { error: marginError, product_id: line.product_id, minimum_sale_price: minimumSalePrice(product), min_margin_percent: Number(product.min_margin_percent || 0) });
            line.product_name_snapshot = product.name;
            const available = Number(product.stock) - Number(product.stock_reserved);
            const minimum = Number(product.stock_min ?? product.min_stock ?? 0);
            if (available < line.quantity) stockShortages.push({ product_id: line.product_id, requested: line.quantity, available });
            if (available - line.quantity < minimum) stockAlerts.push({ product_id: line.product_id, requested: line.quantity, available_after: available - line.quantity, minimum });
          }
          const firstLine = orderLines[0];
          d.product_id = firstLine.product_id;
          d.quantity = firstLine.quantity;
          d.unit_price = firstLine.unit_price;
          d.amount = orderLines.reduce((total, line) => total + line.amount, 0);
          delete d.lines;
        }
        if (t === "purchase_orders") {
          d.code = String(d.code || `COM-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`).trim();
          d.status = String(d.status || "Borrador").trim();
          if (!["Borrador", "Pendiente de envío", "Enviado", "En tránsito", "Parcialmente recibido", "Recibido", "Recibido con incidencia", "Cancelado"].includes(d.status)) return send(res, 400, { error: "El estado del pedido de compra no es válido" });
          const isDraft = d.status === "Borrador";
          const supplierId = Number(d.supplier_id || 0);
          if (!isDraft && (!supplierId || !String(d.order_date || "").trim())) return send(res, 400, { error: "Para confirmar la compra debes indicar proveedor y fecha" });
          const supplier = supplierId ? db.prepare("SELECT payment_terms FROM suppliers WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(supplierId) : null;
          if (supplierId && !supplier) return send(res, 400, { error: "El proveedor de la compra no existe" });
          d.supplier_id = supplierId || null;
          const invoiceDate = String(d.invoice_date || d.order_date || "").slice(0, 10);
          const paymentTermsSnapshot = String(d.payment_terms_snapshot || supplier?.payment_terms || "30 días").trim() || "30 días";
          if (invoiceDate) d.invoice_date = invoiceDate;
          if (supplier || d.payment_terms_snapshot) d.payment_terms_snapshot = paymentTermsSnapshot;
          if (invoiceDate && (supplier || d.payment_due_date)) d.payment_due_date = String(d.payment_due_date || "").slice(0, 10) || addCalendarDays(invoiceDate, paymentTermsDays(paymentTermsSnapshot));
          d.payment_status = String(d.payment_status || "Pendiente").trim() || "Pendiente";
          if (!Array.isArray(d.lines) || !d.lines.length) {
            if (isDraft) {
              purchaseOrderLines = [];
              d.amount = 0;
              delete d.lines;
            } else {
            return send(res, 400, { error: "Añade al menos una línea de producto a la compra" });
            }
          } else {
            purchaseOrderLines = d.lines.map((line) => {
              const productId = Number(line.product_id);
              const quantity = Number(line.quantity || 0);
              const unitCost = Number(line.unit_cost ?? line.unit_price ?? 0);
              return {
                productId,
                quantity,
                unitCost,
                amount: Number(line.amount ?? quantity * unitCost),
                quantityUnit: String(line.quantity_unit || "unidad").trim().slice(0, 40) || "unidad",
                supplierProductName: String(line.supplier_product_name || line.alias_name || "").trim().slice(0, 180),
                supplierRef: String(line.supplier_ref || "").trim().slice(0, 120),
                supplierAliasId: Number(line.supplier_alias_id || 0) || null,
                sourceText: String(line.source_text || "").trim().slice(0, 500),
              };
            }).filter((line) => line.productId && line.quantity > 0 && Number.isFinite(line.unitCost) && line.unitCost >= 0);
            if (!purchaseOrderLines.length) {
              if (!isDraft) return send(res, 400, { error: "Cada línea debe indicar un producto y una cantidad mayor que cero" });
              purchaseOrderLines = [];
            }
            d.amount = purchaseOrderLines.reduce((total, line) => total + line.amount, 0);
            delete d.lines;
          }
        }
        if (["order_lines", "delivery_note_lines"].includes(t)) {
          const productId = Number(d.product_id || 0);
          const product = productId ? db.prepare("SELECT name FROM products WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(productId) : null;
          if (!product) return send(res, 400, { error: "Selecciona un producto disponible para la línea" });
          d.product_name_snapshot = product.name;
          const parentKey = t === "order_lines" ? "order_id" : "delivery_note_id";
          const parentTable = t === "order_lines" ? "orders" : "delivery_notes";
          const parentId = Number(d[parentKey] || 0);
          if (!parentId || !db.prepare(`SELECT id FROM ${parentTable} WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0`).get(parentId)) return send(res, 400, { error: "El documento relacionado no existe" });
        }
        if (t === "payments") {
          const amount = Number(d.amount);
          if (!Number.isFinite(amount) || amount <= 0) return send(res, 400, { error: "El importe del cobro debe ser mayor que cero" });
          if (!d.invoice_id) return send(res, 400, { error: "Selecciona una factura para registrar el cobro" });
          const invoice = db.prepare("SELECT amount,status FROM invoices WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(d.invoice_id));
          if (!invoice) return send(res, 400, { error: "Factura no encontrada" });
          if (String(invoice.status || "") === "Anulada") return send(res, 400, { error: "No se puede cobrar una factura anulada" });
          const paid = db.prepare("SELECT COALESCE(SUM(amount),0) total FROM payments WHERE invoice_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(status,'Aplicado')<>'Anulado' AND voided_at IS NULL").get(Number(d.invoice_id)).total;
          const nextPaid = Number(paid) + amount;
          if (nextPaid > Number(invoice.amount || 0) + 0.01) return send(res, 400, { error: `El cobro supera el importe pendiente (${Math.max(0, Number(invoice.amount || 0) - Number(paid)).toFixed(2)} €)` });
          d.status = "Aplicado";
          d.voided_at = null;
          d.voided_by = null;
          d.void_reason = null;
        }
        if (t === "expenses") {
          const amount = Number(d.amount);
          if (!String(d.expense_date || "").trim()) return send(res, 400, { error: "Indica la fecha del gasto" });
          if (!Number.isFinite(amount) || amount < 0) return send(res, 400, { error: "Indica un importe válido" });
          const attachmentData = String(d.attachment_data || "");
          if (attachmentData && !attachmentData.startsWith("data:")) return send(res, 400, { error: "El justificante no tiene un formato válido" });
          if (attachmentData.length > 11500000) return send(res, 400, { error: "El justificante ocupa demasiado. Sube una imagen de hasta 8 MB" });
          d.status = "Pendiente";
          d.created_by = String(d.created_by || actor).trim() || actor;
        }
        if (t === "returns") {
          const quantity = Number(d.quantity);
          const productId = Number(d.product_id);
          if (!productId || !Number.isFinite(quantity) || quantity <= 0) return send(res, 400, { error: "La devolución debe indicar un producto y una cantidad mayor que cero" });
          const product = db.prepare("SELECT id,name FROM products WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(productId);
          if (!product) return send(res, 400, { error: "Producto no encontrado" });
          const disposition = normalizeReturnDisposition(d);
          if (disposition.error) return send(res, 400, { error: disposition.error });
          Object.assign(d, disposition.values);
          const orderId = Number(d.order_id || 0);
          const shipmentId = Number(d.shipment_id || 0);
          const orderLineId = Number(d.order_line_id || 0);
          const order = orderId ? db.prepare("SELECT id,client_id FROM orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(orderId) : null;
          if (orderId && !order) return send(res, 400, { error: "El pedido relacionado no existe" });
          const shipment = shipmentId ? db.prepare("SELECT id,order_id,client_id FROM shipments WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(shipmentId) : null;
          if (shipmentId && !shipment) return send(res, 400, { error: "El envío relacionado no existe" });
          if (shipment && orderId && Number(shipment.order_id) !== orderId) return send(res, 400, { error: "El envío no pertenece al pedido indicado" });
          const line = orderLineId ? db.prepare("SELECT id,order_id,product_id,quantity FROM order_lines WHERE id=?").get(orderLineId) : null;
          if (orderLineId && !line) return send(res, 400, { error: "La línea del pedido no existe" });
          if (line && orderId && Number(line.order_id) !== orderId) return send(res, 400, { error: "La línea no pertenece al pedido indicado" });
          if (line && Number(line.product_id) !== productId) return send(res, 400, { error: "La línea no corresponde al producto devuelto" });
          if (line && Number(line.quantity || 0) > 0 && quantity > Number(line.quantity)) return send(res, 400, { error: "La devolución supera la cantidad de la línea del pedido" });
          const parentClientId = Number(order?.client_id || shipment?.client_id || 0);
          const suppliedClientId = Number(d.client_id || 0);
          if (suppliedClientId && !db.prepare("SELECT id FROM clients WHERE id=?").get(suppliedClientId)) return send(res, 400, { error: "El cliente de la devolución no existe" });
          if (suppliedClientId && parentClientId && suppliedClientId !== parentClientId) return send(res, 400, { error: "El cliente no corresponde al pedido o envío indicado" });
          d.order_id = orderId || line?.order_id || shipment?.order_id || null;
          d.shipment_id = shipmentId || null;
          d.order_line_id = orderLineId || null;
          d.client_id = parentClientId || suppliedClientId || null;
          const client = d.client_id ? db.prepare("SELECT name FROM clients WHERE id=?").get(Number(d.client_id)) : null;
          if (d.client_id && !client) return send(res, 400, { error: "El cliente de la devolución no existe" });
          d.client_name_snapshot = client?.name || null;
          d.product_name_snapshot = product.name;
          d.status = d.status || "Pendiente";
        }
        if (t === "inventory_movements" && d.product_id && d.quantity) {
          const isExit = String(d.movement_type || "").toLowerCase() === "salida";
          if (isExit && !d.shipment_id) {
            const sourceOrder = d.order_id
              ? db.prepare("SELECT * FROM orders WHERE id=?").get(Number(d.order_id))
              : null;
            const clientId = Number(d.client_id || sourceOrder?.client_id || 0);
            const client = clientId
              ? db.prepare("SELECT * FROM clients WHERE id=?").get(clientId)
              : null;
            if (!client) return send(res, 400, { error: "Toda salida debe estar vinculada a un cliente y a una hoja de carga" });
            const product = db.prepare("SELECT name FROM products WHERE id=?").get(Number(d.product_id));
            const shipmentNow = new Date();
            const shipmentCode = `CAR-${shipmentNow.toISOString().slice(0, 10).replace(/-/g, "")}-${String(Date.now()).slice(-5)}`;
            const expected = sourceOrder?.delivery_date || null;
            const shipment = db.prepare(
              "INSERT INTO shipments(code,order_id,client_id,client_name_snapshot,carrier,status,prepared_at,expected_delivery_at,address,origin_address,packages,notes,prepared_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            ).run(
              shipmentCode,
              sourceOrder?.id || d.order_id || null,
              clientId,
              client.name,
              "Repartos Exclusivas",
              "Preparando",
              shipmentNow.toISOString(),
              expected,
              client.address || "",
              "Calle Inglaterra, Nº5, Parcela 109, Local 3, 34004 Palencia",
              Math.max(1, Math.ceil(Number(d.quantity) / 20)),
              `Hoja de carga creada automáticamente para la salida. Producto: ${product?.name || "Producto"}.`,
              actor,
              shipmentNow.toISOString(),
              shipmentNow.toISOString(),
            );
            d.shipment_id = Number(shipment.lastInsertRowid);
            d.client_id = clientId;
            d.notes = `${d.notes || ""}${d.notes ? " " : ""}Hoja de carga ${shipmentCode}.`;
          }
          const sign = ["salida", "ajuste negativo", "devolución"].includes(String(d.movement_type || "").toLowerCase()) ? -1 : 1;
          db.prepare("UPDATE products SET stock=COALESCE(stock,0)+? WHERE id=?").run(sign * Number(d.quantity), Number(d.product_id));
        }
        if (t === "products") {
          synchronizeProductPricing(d, null, true);
          if (!String(d.warehouse_location || "").trim()) {
            const nextPickingOrder = Number(db.prepare("SELECT COALESCE(MAX(picking_order),0)+1 next FROM products").get().next || 1);
            const aisle = String.fromCharCode(65 + (Math.floor((nextPickingOrder - 1) / 200) % 26));
            d.warehouse_location = `${aisle}-${String(((nextPickingOrder - 1) % 200) + 1).padStart(3, "0")}`;
            d.picking_order = nextPickingOrder;
          }
          d.stock_min = d.stock_min === undefined ? Number(d.min_stock || 0) : Number(d.stock_min || 0);
        }
        if (t === "orders" && d.product_id && d.quantity && !orderLines) {
          const product = db
            .prepare(
              "SELECT stock,COALESCE(stock_reserved,0) stock_reserved FROM products WHERE id=?",
            )
            .get(d.product_id);
          if (!product)
            return send(res, 400, { error: "Producto no encontrado" });
          const available = Number(product.stock) - Number(product.stock_reserved);
          const minimum = Number(product.stock_min ?? product.min_stock ?? 0);
          if (available < Number(d.quantity)) stockShortages.push({ product_id: Number(d.product_id), requested: Number(d.quantity), available });
          if (available - Number(d.quantity) < minimum) stockAlerts.push({ product_id: Number(d.product_id), requested: Number(d.quantity), available_after: available - Number(d.quantity), minimum });
        }
        if (t === "orders" && (stockShortages.length || stockAlerts.length)) d.stock_alert = 1;
        if (t === "orders" && d.collection_point_id) {
          const shippingLocation = db.prepare("SELECT * FROM collection_points WHERE id=? AND (client_id=? OR client_id IS NULL)").get(Number(d.collection_point_id), Number(d.client_id || 0));
          if (!shippingLocation) return send(res, 400, { error: "La ubicación de envío no pertenece al cliente seleccionado" });
          d.address = shippingLocation.address || d.address || "";
        }
        if (t === "orders" && d.code) {
          const existingOrder = db.prepare("SELECT * FROM orders WHERE code=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(String(d.code));
          if (existingOrder) return send(res, 200, { ...existingOrder, idempotent: true });
        }
        if (t === "invoices") {
          const sourceOrder = d.order_id ? db.prepare("SELECT * FROM orders WHERE id=?").get(Number(d.order_id)) : null;
          Object.assign(d, invoiceSnapshotData({ clientId: d.client_id, order: sourceOrder }));
          d.status = String(d.status || "Pendiente");
        }
        const keys = Object.keys(d),
          r = db
            .prepare(
              `INSERT INTO ${t} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
            )
            .run(...keys.map((k) => d[k]));
        if (t === "products" && pendingProductPhoto) {
          try {
            const uploaded = await uploadProductImage(pendingProductPhoto, Number(r.lastInsertRowid), d.name);
            if (uploaded) db.prepare("UPDATE products SET photo_url=?,photo_public_id=?,photo_thumbnail_url=?,photo_web_url=?,photo_bytes=?,photo_width=?,photo_height=?,photo_format=? WHERE id=?").run(uploaded.photo_url, uploaded.photo_public_id, uploaded.photo_thumbnail_url, uploaded.photo_web_url, uploaded.photo_bytes, uploaded.photo_width, uploaded.photo_height, uploaded.photo_format, Number(r.lastInsertRowid));
          } catch {
            db.prepare("UPDATE products SET photo_data=? WHERE id=?").run(pendingProductPhoto, Number(r.lastInsertRowid));
          }
        }
        if (t === "orders") {
          // La notificación de alta debe apuntar al pedido concreto para
          // que el clic abra directamente su modal, no el listado general.
          recordAudit(actor, "POST", `orders/${Number(r.lastInsertRowid)}`, "Alta", `${d.code || "Pedido nuevo"} · pedido registrado`);
        }
        if (t === "expenses") {
          recordAudit(actor, "POST", `expenses/${Number(r.lastInsertRowid)}`, "Registrar gasto", `${d.code || "Gasto nuevo"} · ${Number(d.amount || 0).toFixed(2)} € · ${d.category || "Otros"}`);
        }
        if (t === "notes" && String(d.module || "") === "Preparación de pedidos" && Number(d.important || 0) === 1) {
          recordAudit(actor, "POST", `preparation-incidents/${Number(r.lastInsertRowid)}`, "Incidencia preparación", JSON.stringify({ note_id: Number(r.lastInsertRowid), order_id: Number(d.record_id || 0) || null, content: String(d.content || d.title || "Incidencia de preparación") }));
        }
        if (t === "payments" && d.invoice_id) {
          recalculateInvoicePaymentStatus(d.invoice_id, actor);
        }
        if (t === "orders" && d.product_id && d.quantity)
          db.prepare(
            "UPDATE products SET stock_reserved=COALESCE(stock_reserved,0)+? WHERE id=?",
          ).run(Number(d.quantity), Number(d.product_id));
        if (t === "orders" && orderLines) {
          for (const line of orderLines) {
            db.prepare("INSERT INTO order_lines(order_id,product_id,product_name_snapshot,quantity,quantity_requested,quantity_unit,units_factor,unit_price,discount,vat,amount,prepared,prepared_quantity,preparation_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(Number(r.lastInsertRowid), line.product_id, line.product_name_snapshot, line.quantity, line.quantity_requested, line.quantity_unit, line.units_factor, line.unit_price, line.discount, line.vat, line.amount, 0, 0, "Pendiente", now, now);
            if (line.product_id !== Number(d.product_id)) db.prepare("UPDATE products SET stock_reserved=COALESCE(stock_reserved,0)+? WHERE id=?").run(line.quantity, line.product_id);
          }
        }
        const createdDeliveryNote = t === "orders" ? ensureOrderDeliveryNote(Number(r.lastInsertRowid)) : null;
        if (t === "purchase_orders" && purchaseOrderLines) {
          for (const line of purchaseOrderLines) {
            db.prepare("INSERT INTO purchase_order_lines(purchase_order_id,product_id,quantity,unit_cost,amount,quantity_unit,supplier_product_name,supplier_ref,supplier_alias_id,source_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(Number(r.lastInsertRowid), line.productId, line.quantity, line.unitCost, line.amount, line.quantityUnit, line.supplierProductName || null, line.supplierRef || null, line.supplierAliasId, line.sourceText || null, now, now);
          }
        }
        if (t === "orders") {
          const client = d.client_id ? db.prepare("SELECT name,address,city,opening_time,closing_time,invoice_delivery_method FROM clients WHERE id=?").get(Number(d.client_id)) : null;
          const shippingLocation = d.collection_point_id
            ? db.prepare("SELECT address,opening_time,closing_time FROM collection_points WHERE id=? AND (client_id=? OR client_id IS NULL)").get(Number(d.collection_point_id), Number(d.client_id || 0))
            : null;
          const shipmentCode = `ENV-${new Date().getFullYear()}-${String(Date.now()).slice(-7)}`;
          const loadingNotes = [
            Number(d.urgent || 0) === 1 ? "PEDIDO URGENTE · Revisar todas las líneas antes de preparar." : "",
            String(d.loading_notes || d.notes || "").trim(),
          ].filter(Boolean).join("\n") || "Preparación pendiente de revisión.";
          const createdShipment = db.prepare("INSERT INTO shipments(code,order_id,client_id,client_name_snapshot,collection_point_id,status,preparation_date,urgent,expected_delivery_at,address,packages,incidents,notes,driver_notes,invoice_delivery_method,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(shipmentCode, Number(r.lastInsertRowid), d.client_id || null, client?.name || null, d.collection_point_id || null, "Preparando", d.preparation_date || null, Number(d.urgent || 0), d.delivery_date || d.shipping_date || null, shippingLocation?.address || d.address || client?.address || null, 1, "", loadingNotes, String(d.driver_notes || "").trim(), client?.invoice_delivery_method || "Pendiente de indicar", now, now);
          db.prepare("UPDATE shipments SET delivery_window_start=?,delivery_window_end=?,delivery_city=?,expected_delivery_at=? WHERE id=?").run(d.delivery_window_start || shippingLocation?.opening_time || client?.opening_time || null, d.delivery_window_end || shippingLocation?.closing_time || client?.closing_time || null, shippingLocation?.city || d.delivery_city || client?.city || null, d.delivery_date || d.shipping_date || null, Number(createdShipment.lastInsertRowid));
          invalidateRelatedReadCaches("shipments");
        }
        if (t === "orders" && stockShortages.length) {
          recordAudit(actor, "POST", `orders/${Number(r.lastInsertRowid)}`, "Alerta stock", JSON.stringify(stockShortages));
        }
        if (t === "products" && (d.cost_price !== undefined || d.unit_price !== undefined)) {
          db.prepare("INSERT INTO product_price_history(product_id,supplier_id,price_type,amount,valid_from,source,notes,created_at) VALUES(?,?,?,?,?,?,?,?)").run(Number(r.lastInsertRowid), d.primary_supplier_id || d.supplier_id || null, "Coste", Number(d.real_cost || d.cost_price || 0), now, actor, "Registro de alta o actualización del producto", now);
          db.prepare("INSERT INTO product_price_history(product_id,price_type,amount,valid_from,source,notes,created_at) VALUES(?,?,?,?,?,?,?)").run(Number(r.lastInsertRowid), "Venta", Number(d.unit_price || 0), now, actor, "Tarifa principal", now);
        }
        if (t === "orders" && stockAlerts.length) {
          const names = stockAlerts.map((item) => db.prepare("SELECT name FROM products WHERE id=?").get(item.product_id)?.name || `Producto #${item.product_id}`);
          db.prepare("INSERT INTO notes(title,content,priority,module,record_id,important,completed,created_at) VALUES(?,?,?,?,?,?,?,?)").run(`Revisar stock · ${d.code || "Nuevo pedido"}`, `El pedido queda reservado, pero ${names.join(", ")} quedará por debajo del stock mínimo o sin unidades suficientes. Revisa reposición antes de preparar.`, stockShortages.length ? "Urgente" : "Alta", "Stock", Number(r.lastInsertRowid), 1, 0, now);
        }
        if (t === "invoices") {
          ensureLegacyInvoiceBaseLine(db.prepare("SELECT * FROM invoices WHERE id=?").get(Number(r.lastInsertRowid)));
          const totals = recalculateInvoiceTax(Number(r.lastInsertRowid), actor);
          if (totals) Object.assign(d, { amount: totals.amount, base_amount: totals.base_amount, vat_amount: totals.vat_amount, equivalence_surcharge_amount: totals.equivalence_surcharge_amount, equivalence_surcharge_breakdown: JSON.stringify(totals.equivalence_surcharge_breakdown || []) });
        }
        if (t === "delivery_notes" && Number(d.gtr_enabled ?? 1) !== 0) {
          appendGtrDeliveryLine(Number(r.lastInsertRowid));
          invalidateReadCache("delivery_note_lines");
        }
        if (t === "invoice_lines" && d.invoice_id) { recalculateInvoiceTax(d.invoice_id, actor); markInvoicePdfStale(d.invoice_id); }
        if (t === "order_lines" && d.order_id) markCommercialDocumentPdfStale("order", d.order_id);
        if (t === "order_lines" && Number(d.order_id || 0) > 0) {
          const deliveryNote = ensureOrderDeliveryNote(Number(d.order_id));
          if (deliveryNote) { try { await ensureCommercialDocumentPdf("delivery", deliveryNote.id, actor); } catch {} }
        }
        if (t === "quote_lines" && d.quote_id) markCommercialDocumentPdfStale("quote", d.quote_id);
        const createdRecord = t === "purchase_orders"
          ? { id: Number(r.lastInsertRowid), ...d, ...purchasePaymentInfo({ id: Number(r.lastInsertRowid), ...d }) }
          : { id: Number(r.lastInsertRowid), ...d };
        if (t === "shipments") createdRecord.public_tracking_token = ensureShipmentTrackingToken(Number(r.lastInsertRowid));
        if (t === "products") Object.assign(createdRecord, db.prepare("SELECT photo_url,photo_public_id,photo_thumbnail_url,photo_web_url,photo_bytes,photo_width,photo_height,photo_format FROM products WHERE id=?").get(Number(r.lastInsertRowid)) || {});
        if (t === "orders") {
          createdRecord.stock_alerts = [...stockShortages, ...stockAlerts];
          if (createdDeliveryNote) Object.assign(createdRecord, { delivery_note_id: createdDeliveryNote.id, delivery_note_code: createdDeliveryNote.code });
        }
        if (t === "invoices" && String(d.status || "") !== "Anulada") Object.assign(createdRecord, recalculateInvoicePaymentStatus(Number(r.lastInsertRowid), actor) || {});
        if (t === "orders" || t === "quotes") {
          try {
            const pdf = await ensureCommercialDocumentPdf(t === "orders" ? "order" : "quote", Number(r.lastInsertRowid), actor);
            Object.assign(createdRecord, { pdf_public_id: pdf.pdf_public_id, pdf_url: pdf.pdf_url, pdf_bytes: pdf.pdf_bytes, pdf_generated_at: pdf.pdf_generated_at, pdf_status: pdf.pdf_status, share_token: pdf.share_token, share_url: documentShareUrl(req, t === "orders" ? "order" : "quote", pdf.share_token) });
          } catch (error) {
            createdRecord.pdf_status = "Pendiente · PDF no generado";
            createdRecord.pdf_error = error?.message || "No se pudo generar el PDF";
          }
        }
        if (t === "orders" && createdDeliveryNote) {
          try {
            const deliveryPdf = await ensureCommercialDocumentPdf("delivery", createdDeliveryNote.id, actor);
            createdRecord.delivery_note_pdf_status = deliveryPdf.pdf_status || null;
          } catch (error) {
            createdRecord.delivery_note_pdf_status = "Pendiente · PDF no generado";
            createdRecord.delivery_note_pdf_error = error?.message || "No se pudo generar el PDF del albarán";
          }
        }
        if (t === "orders") {
          try {
            const orderForNotification = db.prepare("SELECT o.*,c.email client_email FROM orders o LEFT JOIN clients c ON c.id=o.client_id WHERE o.id=?").get(Number(r.lastInsertRowid));
            const notification = await sendPortalOrderEmail(orderForNotification, createdRecord.share_url || null, orderForNotification?.client_email);
            createdRecord.client_notification = notification.mode === "resend" ? "Enviada" : "No configurada";
          } catch (error) {
            createdRecord.client_notification = "Pendiente";
            createdRecord.client_notification_error = error?.message || "No se pudo enviar el aviso";
          }
        }
        return send(res, 201, createdRecord);
      }
      if (req.method === "DELETE") {
        if (t === "invoice_lines") {
          const line = db.prepare("SELECT invoice_id FROM invoice_lines WHERE id=?").get(Number(p[2]));
          const invoice = line?.invoice_id ? db.prepare("SELECT status FROM invoices WHERE id=?").get(Number(line.invoice_id)) : null;
          if (String(invoice?.status || "") === "Anulada") return send(res, 409, { error: "No se pueden modificar líneas de una factura anulada. Se conserva como historial." });
        }
        invalidateRelatedReadCaches(t);
        const now = new Date().toISOString();
        if (t === "payments") {
          const payment = db.prepare("SELECT * FROM payments WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(p[2]));
          if (!payment) return send(res, 404, { error: "Cobro no encontrado" });
          if (String(payment.status || "Aplicado") === "Anulado" || payment.voided_at) return send(res, 200, { ok: true, annulled: 1, id: Number(p[2]), already_annulled: true });
          const reason = String(d.reason || d.void_reason || "Anulación solicitada desde el CRM").trim();
          db.prepare("UPDATE payments SET status='Anulado',voided_at=?,voided_by=?,void_reason=?,updated_at=? WHERE id=?").run(now, actor, reason, now, Number(p[2]));
          const recalculated = payment.invoice_id ? recalculateInvoicePaymentStatus(payment.invoice_id, actor) : null;
          recordAudit(actor, "POST", `payments/${Number(p[2])}/void`, "Anular cobro", JSON.stringify({ payment_id: Number(p[2]), invoice_id: payment.invoice_id || null, amount: Number(payment.amount || 0), reason, invoice_status: recalculated?.status || null }));
          return send(res, 200, { ok: true, annulled: 1, id: Number(p[2]), status: "Anulado", voided_at: now, voided_by: actor, void_reason: reason, invoice: recalculated ? { id: recalculated.id, status: recalculated.status, paid_amount: recalculated.paid_amount, outstanding_amount: recalculated.outstanding_amount } : null });
        }
        if (t === "orders") {
          const order = db.prepare("SELECT * FROM orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(p[2]));
          if (!order) return send(res, 404, { error: "Registro no encontrado" });
          const terminal = ["Enviado", "En reparto", "Entregado", "Cancelado"].includes(String(order.status || ""));
          if (!terminal) {
            const lines = db.prepare("SELECT product_id,quantity FROM order_lines WHERE order_id=?").all(Number(p[2]));
            if (lines.length) {
              for (const line of lines) db.prepare("UPDATE products SET stock_reserved=MAX(0,COALESCE(stock_reserved,0)-?) WHERE id=?").run(Number(line.quantity || 0), Number(line.product_id));
            } else if (order.product_id && order.quantity) {
              db.prepare("UPDATE products SET stock_reserved=MAX(0,COALESCE(stock_reserved,0)-?) WHERE id=?").run(Number(order.quantity), Number(order.product_id));
            }
          }
          db.prepare("UPDATE shipments SET status='Cancelado',updated_at=? WHERE order_id=? AND status NOT IN ('Enviado','En reparto','Entregado','Cancelado')").run(now, Number(p[2]));
          db.prepare("UPDATE notes SET deleted=1,deleted_at=?,deleted_by=?,updated_at=? WHERE module='Stock' AND record_id=? AND title LIKE 'Revisar stock ·%' AND CAST(COALESCE(deleted,0) AS INTEGER)=0").run(now, actor, now, Number(p[2]));
        }
        const result = db.prepare(`UPDATE ${t} SET deleted=1,deleted_at=?,deleted_by=?,updated_at=? WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0`).run(now, actor, now, p[2]);
        if (!result.changes) return send(res, 404, { error: "Registro no encontrado" });
        if (t === "invoice_lines") {
          const line = db.prepare("SELECT invoice_id FROM invoice_lines WHERE id=?").get(Number(p[2]));
          if (line?.invoice_id) { recalculateInvoiceTax(line.invoice_id, actor); markInvoicePdfStale(line.invoice_id); }
        }
        if (t === "order_lines") {
          const line = db.prepare("SELECT order_id FROM order_lines WHERE id=?").get(Number(p[2]));
          if (line?.order_id) {
            markCommercialDocumentPdfStale("order", line.order_id);
            const deliveryNote = ensureOrderDeliveryNote(Number(line.order_id));
            if (deliveryNote) { try { await ensureCommercialDocumentPdf("delivery", deliveryNote.id, actor); } catch {} }
          }
        }
        if (t === "quote_lines") {
          const line = db.prepare("SELECT quote_id FROM quote_lines WHERE id=?").get(Number(p[2]));
          if (line?.quote_id) markCommercialDocumentPdfStale("quote", line.quote_id);
        }
        if (t === "invoices") invalidateReadCache("invoices");
        return send(res, 200, { ok: true, deleted: 1 });
      }
      if (req.method === "PUT") {
        if (t === "products" && String(d.sku || "").trim()) {
          const duplicate = db.prepare("SELECT id FROM products WHERE LOWER(TRIM(COALESCE(sku,'')))=LOWER(TRIM(?)) AND id<>? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(String(d.sku), Number(p[2]));
          if (duplicate) return send(res, 409, { error: "Ya existe un producto con ese SKU" });
        }
        invalidateRelatedReadCaches(t);
        const currentRecord = db.prepare(`SELECT * FROM ${t} WHERE id=?`).get(Number(p[2]));
        if (!currentRecord) return send(res, 404, { error: "Registro no encontrado" });
        if (t === "invoice_lines") {
          const invoice = db.prepare("SELECT status FROM invoices WHERE id=?").get(Number(currentRecord.invoice_id));
          if (String(invoice?.status || "") === "Anulada") return send(res, 409, { error: "No se pueden modificar líneas de una factura anulada. Se conserva como historial." });
        }
        if (t === "invoices" && String(currentRecord.status || "") === "Anulada") return send(res, 409, { error: "Una factura anulada es de solo lectura y no se puede reactivar ni modificar. Crea una factura nueva desde los albaranes liberados." });
        if (t === "invoices" && String(d.status || "") === "Anulada" && String(currentRecord.status || "") !== "Anulada") {
          const activePayment = db.prepare("SELECT id FROM payments WHERE invoice_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(status,'Aplicado')<>'Anulado' AND voided_at IS NULL LIMIT 1").get(Number(p[2]));
          if (activePayment) return send(res, 409, { error: "Anula primero los cobros activos desde Cobros. Así se conserva el historial y el estado de la factura." });
        }
        if (t === "payments") {
          if (String(currentRecord.status || "Aplicado") === "Anulado" || currentRecord.voided_at) return send(res, 409, { error: "Un cobro anulado no se puede editar; registra un nuevo cobro si necesitas corregirlo" });
          for (const field of ["invoice_id", "amount", "payment_date"]) {
            if (d[field] !== undefined && String(d[field] ?? "") !== String(currentRecord[field] ?? "")) return send(res, 409, { error: "Los datos económicos de un cobro son inmutables; anúlalo y registra uno nuevo" });
          }
        }
        const currentPurchase = t === "purchase_orders" ? db.prepare("SELECT * FROM purchase_orders WHERE id=?").get(Number(p[2])) : null;
        let purchaseOrderLinesToReplace = null;
        if (t === "purchase_orders") {
          const supplierId = Number(d.supplier_id ?? currentPurchase?.supplier_id ?? 0);
          const supplier = supplierId ? db.prepare("SELECT payment_terms FROM suppliers WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(supplierId) : null;
          const nextStatus = String(d.status ?? currentPurchase?.status ?? "Borrador").trim() || "Borrador";
          const isDraft = nextStatus === "Borrador";
          if (!supplier && !isDraft) return send(res, 400, { error: "Para confirmar la compra debes indicar un proveedor" });
          if (d.supplier_id !== undefined) d.supplier_id = supplierId || null;
          const paymentTermsSnapshot = String(d.payment_terms_snapshot ?? currentPurchase?.payment_terms_snapshot ?? supplier?.payment_terms ?? "30 días").trim() || "30 días";
          const invoiceDate = String(d.invoice_date ?? currentPurchase?.invoice_date ?? d.order_date ?? currentPurchase?.order_date ?? "").slice(0, 10);
          const paymentFieldsChanged = ["supplier_id", "invoice_date", "order_date", "payment_terms_snapshot", "payment_due_date"].some((field) => d[field] !== undefined);
          if (paymentFieldsChanged && invoiceDate) {
            d.invoice_date = invoiceDate;
            d.payment_terms_snapshot = paymentTermsSnapshot;
            d.payment_due_date = String(d.payment_due_date || "").slice(0, 10) || addCalendarDays(invoiceDate, paymentTermsDays(paymentTermsSnapshot));
          }
          if (d.payment_status !== undefined) {
            const paymentStatus = String(d.payment_status || "Pendiente").trim();
            if (!["Pendiente", "Pagada", "Anulada"].includes(paymentStatus)) return send(res, 400, { error: "El estado de pago no es válido" });
            d.payment_status = paymentStatus;
            if (paymentStatus === "Pagada" && !currentPurchase?.payment_paid_at && !d.payment_paid_at) d.payment_paid_at = new Date().toISOString();
            if (paymentStatus !== "Pagada" && d.payment_paid_at === undefined && currentPurchase?.payment_status === "Pagada") d.payment_paid_at = null;
          }
          if (d.status !== undefined) {
            const nextStatus = String(d.status || "").trim();
            if (!["Borrador", "Pendiente de envío", "Enviado", "En tránsito", "Parcialmente recibido", "Recibido", "Recibido con incidencia", "Cancelado"].includes(nextStatus)) return send(res, 400, { error: "El estado del pedido de compra no es válido" });
            if (["Recibido", "Recibido con incidencia", "Parcialmente recibido"].includes(nextStatus) && nextStatus !== String(currentPurchase?.status || "")) return send(res, 409, { error: "Registra la mercancía desde Entradas para validar cantidades y actualizar el stock" });
            if (nextStatus === "Cancelado" && db.prepare("SELECT id FROM goods_receipts WHERE purchase_order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(Number(p[2]))) return send(res, 409, { error: "Este pedido ya tiene una entrada registrada. Completa su seguimiento desde Entradas." });
          }
          if (Array.isArray(d.lines)) {
            if (!["Borrador", "Pendiente de envío", "Enviado", "En tránsito"].includes(String(currentPurchase?.status || "Borrador"))) return send(res, 409, { error: "Las líneas solo se pueden modificar antes de validar una recepción" });
            if (db.prepare("SELECT id FROM goods_receipts WHERE purchase_order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(Number(p[2]))) return send(res, 409, { error: "El pedido ya tiene una entrada vinculada y no se pueden cambiar sus líneas" });
            purchaseOrderLinesToReplace = d.lines.map((line) => ({
              productId: Number(line.product_id),
              quantity: Number(line.quantity || 0),
              unitCost: Number(line.unit_cost || 0),
              quantityUnit: String(line.quantity_unit || "unidad").trim().slice(0, 40) || "unidad",
              supplierProductName: String(line.supplier_product_name || "").trim().slice(0, 180),
              supplierRef: String(line.supplier_ref || "").trim().slice(0, 120),
              supplierAliasId: Number(line.supplier_alias_id || 0) || null,
              sourceText: String(line.source_text || "").trim().slice(0, 500),
            })).filter((line) => line.productId && line.quantity > 0 && Number.isFinite(line.unitCost) && line.unitCost >= 0);
            if (!purchaseOrderLinesToReplace.length && !isDraft) return send(res, 400, { error: "El pedido debe conservar al menos un producto con cantidad válida" });
            d.amount = purchaseOrderLinesToReplace.reduce((sum, line) => sum + line.quantity * line.unitCost, 0);
            delete d.lines;
          }
        }
        let normalizedLotAllocations = null;
        if (t === "order_lines" && incomingLotAllocations) {
          const currentLine = db.prepare("SELECT quantity,lot_code,expiry_date,prepared_quantity FROM order_lines WHERE id=?").get(Number(p[2]));
          const requestedQuantity = Number(currentLine?.quantity || 0);
          normalizedLotAllocations = incomingLotAllocations.map((allocation) => {
            const quantity = Number(allocation?.quantity || 0);
            if (!Number.isFinite(quantity) || quantity < 0) throw new Error("La cantidad de cada lote debe ser un número igual o mayor que cero");
            return {
              lot_id: Number(allocation?.lot_id || 0) || null,
              lot_code: String(allocation?.lot_code || "").trim() || null,
              expiry_date: String(allocation?.expiry_date || "").trim() || null,
              quantity,
            };
          }).filter((allocation) => allocation.lot_code || allocation.expiry_date || allocation.quantity > 0);
          const preparedQuantity = normalizedLotAllocations.reduce((total, allocation) => total + allocation.quantity, 0);
          if (preparedQuantity > requestedQuantity + 0.0001) return send(res, 400, { error: `La suma de los lotes (${preparedQuantity}) supera la cantidad pedida (${requestedQuantity})` });
          d.prepared_quantity = preparedQuantity;
          d.lot_code = normalizedLotAllocations[0]?.lot_code || null;
          d.expiry_date = normalizedLotAllocations[0]?.expiry_date || null;
          if (d.prepared === undefined) d.prepared = 0;
          if (d.preparation_status === undefined) d.preparation_status = preparedQuantity > 0 ? "Pendiente" : "Pendiente";
        }
        if (t === "orders") {
          const currentOrder = db.prepare("SELECT status FROM orders WHERE id=?").get(Number(p[2]));
          const terminal = ["Enviado", "En reparto", "Entregado", "Cancelado"].includes(String(currentOrder?.status || ""));
          const allowedAfterClose = new Set(["billing_status", "billed", "updated_at"]);
          if (terminal && Object.keys(d).some((key) => !allowedAfterClose.has(key))) return send(res, 409, { error: "Los pedidos enviados o cerrados no se pueden editar" });
        }
        if (t === "goods_receipts") {
          const currentReceipt = db.prepare("SELECT * FROM goods_receipts WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(p[2]));
          if (!currentReceipt) return send(res, 404, { error: "Entrada no encontrada" });
          if (d.validation_status !== undefined) {
            const nextValidationStatus = String(d.validation_status || "");
            if (!["Pendiente", "Validada", "Rechazada"].includes(nextValidationStatus)) return send(res, 400, { error: "El estado de validación no es válido" });
            if (nextValidationStatus === "Validada" && Number(currentReceipt.stock_applied || 0) === 0) {
              const pendingLine = db.prepare("SELECT id,product_name_snapshot FROM goods_receipt_lines WHERE receipt_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 AND COALESCE(status,'Pendiente')='Pendiente' LIMIT 1").get(Number(p[2]));
              if (pendingLine) return send(res, 409, { error: `Revisa primero el resultado de ${pendingLine.product_name_snapshot || "cada producto"}.` });
            }
            if (Number(currentReceipt.stock_applied || 0) === 1 && nextValidationStatus !== "Validada") {
              return send(res, 409, { error: "El stock de esta entrada ya se incorporó. Para rechazarla, registra primero el ajuste de inventario correspondiente." });
            }
            if (["Pendiente", "Rechazada"].includes(nextValidationStatus) && Number(currentReceipt.stock_applied || 0) === 0) {
              const nextValidatedBy = null;
              const nextValidatedAt = null;
              db.prepare("UPDATE goods_receipts SET validation_status=?,validated_by=?,validated_at=?,updated_at=? WHERE id=?").run(nextValidationStatus, nextValidatedBy, nextValidatedAt, new Date().toISOString(), Number(p[2]));
            } else {
              const now = new Date().toISOString();
              if (nextValidationStatus === "Validada" && Number(currentReceipt.stock_applied || 0) === 0 && Number(currentReceipt.stock_on_validation ?? 1) === 1) {
                if (!remoteMode) db.exec("BEGIN");
                try {
                  applyGoodsReceiptStock(currentReceipt, actor, now);
                  db.prepare("UPDATE goods_receipts SET validation_status='Validada',validated_by=?,validated_at=?,updated_at=? WHERE id=?").run(String(d.validated_by || actor), now, now, Number(p[2]));
                  if (currentReceipt.purchase_order_id) {
                    const purchaseOrderId = Number(currentReceipt.purchase_order_id);
                    const ordered = new Map(db.prepare("SELECT product_id,SUM(quantity) quantity FROM purchase_order_lines WHERE purchase_order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 GROUP BY product_id").all(purchaseOrderId).map((line) => [Number(line.product_id), Number(line.quantity || 0)]));
                    const alreadyReceived = new Map(db.prepare("SELECT gl.product_id,SUM(CASE WHEN gl.status='Producto equivocado' THEN 0 ELSE MAX(0,COALESCE(gl.received_quantity,0)-COALESCE(gl.damaged_quantity,0)-COALESCE(gl.substituted_quantity,0)) END) quantity FROM goods_receipt_lines gl JOIN goods_receipts gr ON gr.id=gl.receipt_id WHERE gr.purchase_order_id=? AND gr.validation_status='Validada' AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0 GROUP BY gl.product_id").all(purchaseOrderId).map((line) => [Number(line.product_id), Number(line.quantity || 0)]));
                    const partial = [...ordered.entries()].some(([productId, quantity]) => Number(alreadyReceived.get(productId) || 0) + 0.0001 < quantity);
                    const hasIncident = Boolean(db.prepare("SELECT id FROM goods_receipt_incidents WHERE receipt_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(Number(p[2])));
                    db.prepare("UPDATE purchase_orders SET status=?,updated_at=? WHERE id=?").run(hasIncident ? "Recibido con incidencia" : partial ? "Parcialmente recibido" : "Recibido", now, purchaseOrderId);
                  }
                  if (!remoteMode) db.exec("COMMIT");
                } catch (error) {
                  if (!remoteMode) { try { db.exec("ROLLBACK"); } catch {} }
                  return send(res, 500, { error: error?.message || "No se pudo validar la entrada ni actualizar el stock" });
                }
              } else {
                const nextValidatedBy = nextValidationStatus === "Validada" ? String(d.validated_by || actor) : null;
                const nextValidatedAt = nextValidationStatus === "Validada" ? String(d.validated_at || now) : null;
                db.prepare("UPDATE goods_receipts SET validation_status=?,validated_by=?,validated_at=?,updated_at=? WHERE id=?").run(nextValidationStatus, nextValidatedBy, nextValidatedAt, now, Number(p[2]));
                if (nextValidationStatus === "Validada" && currentReceipt.purchase_order_id) {
                  const purchaseOrderId = Number(currentReceipt.purchase_order_id);
                  const ordered = new Map(db.prepare("SELECT product_id,SUM(quantity) quantity FROM purchase_order_lines WHERE purchase_order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 GROUP BY product_id").all(purchaseOrderId).map((line) => [Number(line.product_id), Number(line.quantity || 0)]));
                  const alreadyReceived = new Map(db.prepare("SELECT gl.product_id,SUM(CASE WHEN gl.status='Producto equivocado' THEN 0 ELSE MAX(0,COALESCE(gl.received_quantity,0)-COALESCE(gl.damaged_quantity,0)-COALESCE(gl.substituted_quantity,0)) END) quantity FROM goods_receipt_lines gl JOIN goods_receipts gr ON gr.id=gl.receipt_id WHERE gr.purchase_order_id=? AND gr.validation_status='Validada' AND CAST(COALESCE(gr.deleted,0) AS INTEGER)=0 AND CAST(COALESCE(gl.deleted,0) AS INTEGER)=0 GROUP BY gl.product_id").all(purchaseOrderId).map((line) => [Number(line.product_id), Number(line.quantity || 0)]));
                  const partial = [...ordered.entries()].some(([productId, quantity]) => Number(alreadyReceived.get(productId) || 0) + 0.0001 < quantity);
                  const hasIncident = Boolean(db.prepare("SELECT id FROM goods_receipt_incidents WHERE receipt_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0 LIMIT 1").get(Number(p[2])));
                  db.prepare("UPDATE purchase_orders SET status=?,updated_at=? WHERE id=?").run(hasIncident ? "Recibido con incidencia" : partial ? "Parcialmente recibido" : "Recibido", now, purchaseOrderId);
                }
              }
            }
            const updatedReceipt = db.prepare("SELECT * FROM goods_receipts WHERE id=?").get(Number(p[2]));
            recordAudit(actor, "PUT", `goods_receipts/${Number(p[2])}`, "Validar entrada", JSON.stringify({ validation_status: updatedReceipt.validation_status, stock_applied: Number(updatedReceipt.stock_applied || 0) === 1 }));
            invalidateRelatedReadCaches("goods_receipts");
            invalidateRelatedReadCaches("inventory_movements");
            invalidateReadCache("products");
            return send(res, 200, updatedReceipt);
          }
          if (d.stock_applied !== undefined || d.stock_applied_at !== undefined || d.stock_applied_by !== undefined) return send(res, 400, { error: "El estado del stock solo cambia al validar la entrada" });
          if (d.stock_on_validation !== undefined && Number(currentReceipt.stock_applied || 0) === 1) return send(res, 409, { error: "No se puede cambiar la opción de stock después de incorporarlo" });
          const counterpartyType = String(d.counterparty_type || currentReceipt?.counterparty_type || "Proveedor") === "Cliente" ? "Cliente" : "Proveedor";
          const supplierId = counterpartyType === "Proveedor" ? Number(d.supplier_id ?? currentReceipt?.supplier_id ?? 0) : 0;
          const clientId = counterpartyType === "Cliente" ? Number(d.client_id ?? currentReceipt?.client_id ?? 0) : 0;
          const warehouseId = Number(d.warehouse_id || 0);
          if (counterpartyType === "Proveedor" && d.supplier_id !== undefined && !db.prepare("SELECT id FROM suppliers WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(supplierId)) return send(res, 400, { error: "El proveedor de la entrada no existe" });
          if (counterpartyType === "Cliente" && d.client_id !== undefined && !db.prepare("SELECT id FROM clients WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(clientId)) return send(res, 400, { error: "El cliente de la entrada no existe" });
          if (d.warehouse_id !== undefined && !db.prepare("SELECT id FROM warehouses WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(warehouseId)) return send(res, 400, { error: "El almacén de la entrada no existe" });
          if (d.purchase_order_id && !db.prepare("SELECT id FROM purchase_orders WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(d.purchase_order_id))) return send(res, 400, { error: "El pedido de compra relacionado no existe" });
          if (d.purchase_invoice_id && !db.prepare("SELECT id FROM invoices WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(Number(d.purchase_invoice_id))) return send(res, 400, { error: "La factura de compra relacionada no existe" });
          if (Number(currentReceipt.stock_applied || 0) === 1 && ((d.warehouse_id !== undefined && Number(d.warehouse_id) !== Number(currentReceipt.warehouse_id)) || (d.receipt_date !== undefined && String(d.receipt_date) !== String(currentReceipt.receipt_date)))) return send(res, 409, { error: "No se puede cambiar el almacén o la fecha después de incorporar el stock. Registra un ajuste de inventario." });
        }
        if (t === "products" && pendingProductPhoto) {
          try {
            const uploaded = await uploadProductImage(pendingProductPhoto, Number(p[2]), d.name || db.prepare("SELECT name FROM products WHERE id=?").get(Number(p[2]))?.name);
            if (uploaded) Object.assign(d, uploaded);
            else Object.assign(d, { photo_data: pendingProductPhoto, photo_url: null, photo_public_id: null, photo_thumbnail_url: null, photo_web_url: null, photo_bytes: 0, photo_width: 0, photo_height: 0, photo_format: null });
          } catch {
            Object.assign(d, { photo_data: pendingProductPhoto, photo_url: null, photo_public_id: null, photo_thumbnail_url: null, photo_web_url: null, photo_bytes: 0, photo_width: 0, photo_height: 0, photo_format: null });
          }
        }
        d.updated_at = new Date().toISOString();
        for (const key of ["stock_alerts", "client_name", "client_city", "billed", "billing_status", "available_stock", "stock_status", "product_name", "warehouse_name"]) delete d[key];
        if (t === "invoices") {
          for (const key of ["client_legal_name", "client_tax_id", "client_address", "client_email", "client_phone", "paid_amount", "outstanding_amount"]) delete d[key];
        }
        if (t === "delivery_notes") delete d.shipment_id;
        if (t === "returns") {
          const currentReturn = db.prepare("SELECT * FROM returns WHERE id=?").get(Number(p[2]));
          if (!currentReturn) return send(res, 404, { error: "Devolución no encontrada" });
          if (currentReturn.stock_applied_at && ["quantity", "product_id", "lot_id", "lot_code_snapshot", "expiry_date_snapshot", "stock_destination"].some((field) => d[field] !== undefined)) {
            return send(res, 409, { error: "Una devolución ya aplicada no puede cambiar de cantidad, producto ni destino" });
          }
          const disposition = normalizeReturnDisposition({ ...currentReturn, ...d });
          if (disposition.error) return send(res, 400, { error: disposition.error });
          Object.assign(d, disposition.values);
          const nextStatus = String(d.status || currentReturn?.status || "Pendiente");
          const acceptedStatuses = ["Recibida", "Aprobada", "Aceptada"];
          if (acceptedStatuses.includes(nextStatus) && !currentReturn?.stock_applied_at) {
            const quantity = Number(d.quantity ?? currentReturn?.quantity ?? 0);
            const productId = Number(d.product_id ?? currentReturn?.product_id ?? 0);
            if (!Number.isFinite(quantity) || quantity <= 0 || !productId) return send(res, 400, { error: "La devolución debe tener un producto y una cantidad válida" });
            const product = db.prepare("SELECT id FROM products WHERE id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").get(productId);
            if (!product) return send(res, 400, { error: "Producto no encontrado" });
            const appliedAt = new Date().toISOString();
            const stockDestination = String(d.stock_destination || currentReturn?.stock_destination || "Stock disponible").trim();
            const stockEffect = stockDestination === "Stock disponible" ? quantity : 0;
            const quarantineQuantity = stockDestination === "Cuarentena" ? quantity : 0;
            const wasteQuantity = stockDestination === "Merma" ? quantity : 0;
            const lotId = Number(d.lot_id ?? currentReturn?.lot_id ?? 0) || null;
            const lot = lotId ? db.prepare("SELECT * FROM product_lots WHERE id=? AND product_id=?").get(lotId, productId) : null;
            if (lot) {
              db.prepare("UPDATE product_lots SET quantity=COALESCE(quantity,0)+?,quarantine_quantity=COALESCE(quarantine_quantity,0)+?,waste_quantity=COALESCE(waste_quantity,0)+?,updated_at=? WHERE id=?").run(stockEffect, quarantineQuantity, wasteQuantity, appliedAt, lot.id);
              d.lot_id = Number(lot.id);
            } else if (stockEffect || quarantineQuantity || wasteQuantity) {
              const lotCode = String(d.lot_code_snapshot || currentReturn?.lot_code_snapshot || `DEV-${d.code || currentReturn?.code || p[2]}`).trim();
              const createdLot = db.prepare("INSERT INTO product_lots(product_id,lot_code,quantity,quarantine_quantity,waste_quantity,expiry_date,received_date,warehouse_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(productId, lotCode, stockEffect, quarantineQuantity, wasteQuantity, d.expiry_date_snapshot ?? currentReturn?.expiry_date_snapshot ?? null, appliedAt.slice(0, 10), d.warehouse_id ?? currentReturn?.warehouse_id ?? null, appliedAt, appliedAt);
              d.lot_id = Number(createdLot.lastInsertRowid);
              d.lot_code_snapshot = lotCode;
            }
            db.prepare("UPDATE products SET stock=COALESCE(stock,0)+? WHERE id=?").run(stockEffect, productId);
            const movementNotes = `${d.reason || currentReturn?.reason || "Devolución de cliente aceptada"} · Destino: ${stockDestination}${d.quarantine_reason ? ` · Motivo: ${d.quarantine_reason}` : ""}`;
            db.prepare("INSERT INTO inventory_movements(product_id,warehouse_id,movement_type,quantity,stock_effect,reference,notes,movement_date,created_by) VALUES(?,?,?,?,?,?,?,?,?)").run(productId, d.warehouse_id ?? currentReturn?.warehouse_id ?? null, stockDestination === "Stock disponible" ? "Devolución" : stockDestination, quantity, stockEffect, d.code || currentReturn?.code || `DEV-${p[2]}`, movementNotes, appliedAt, actor);
            d.stock_applied_at = appliedAt;
            d.stock_applied_by = actor;
            d.stock_applied_quantity = stockEffect;
            d.authorized_by = d.authorized_by || actor;
            d.authorized_at = d.authorized_at || appliedAt;
            recordAudit(actor, "PUT", `returns/${Number(p[2])}`, "Aplicar devolución", JSON.stringify({ product_id: productId, quantity, stock_destination: stockDestination, stock_effect: stockEffect, status: nextStatus }));
          }
        }
        if (t === "order_lines" && d.quantity !== undefined) {
          const oldLine = db.prepare("SELECT ol.*,o.status order_status FROM order_lines ol LEFT JOIN orders o ON o.id=ol.order_id WHERE ol.id=?").get(Number(p[2]));
          if (oldLine && (d.unit_price !== undefined || d.discount !== undefined)) {
            const product = db.prepare("SELECT * FROM products WHERE id=?").get(Number(oldLine.product_id));
            const marginError = validateOrderLineMargin({ ...oldLine, ...d }, product);
            if (marginError) return send(res, 422, { error: marginError, minimum_sale_price: minimumSalePrice(product), min_margin_percent: Number(product?.min_margin_percent || 0) });
          }
          if (oldLine && !["Enviado", "En reparto", "Entregado", "Cancelado"].includes(String(oldLine.order_status || ""))) {
            const delta = Number(d.quantity || 0) - Number(oldLine.quantity || 0);
            if (delta) db.prepare("UPDATE products SET stock_reserved=MAX(0,COALESCE(stock_reserved,0)+?) WHERE id=?").run(delta, Number(oldLine.product_id));
          }
        }
        if (t === "order_lines" && (d.unit_price !== undefined || d.discount !== undefined) && d.quantity === undefined) {
          const oldLine = db.prepare("SELECT ol.*,o.status order_status FROM order_lines ol LEFT JOIN orders o ON o.id=ol.order_id WHERE ol.id=?").get(Number(p[2]));
          if (oldLine) {
            const product = db.prepare("SELECT * FROM products WHERE id=?").get(Number(oldLine.product_id));
            const marginError = validateOrderLineMargin({ ...oldLine, ...d }, product);
            if (marginError) return send(res, 422, { error: marginError, minimum_sale_price: minimumSalePrice(product), min_margin_percent: Number(product?.min_margin_percent || 0) });
          }
        }
        if (t === "shipments" && d.status) {
          const oldShipment = db.prepare("SELECT * FROM shipments WHERE id=?").get(Number(p[2]));
          const movingOut = ["Enviado", "En reparto", "Entregado"].includes(String(d.status)) && !["Enviado", "En reparto", "Entregado"].includes(String(oldShipment?.status || ""));
          const cancelling = String(d.status) === "Cancelado" && String(oldShipment?.status || "") !== "Cancelado";
          if (oldShipment?.order_id && (movingOut || cancelling) && !oldShipment.stock_released_at) {
            const lines = db.prepare("SELECT * FROM order_lines WHERE order_id=?").all(Number(oldShipment.order_id));
            for (const line of lines) {
              const reserved = Number(line.quantity || 0);
              const shipped = movingOut ? (Number(line.prepared_quantity || 0) > 0 ? Number(line.prepared_quantity) : reserved) : 0;
              db.prepare("UPDATE products SET stock_reserved=MAX(0,COALESCE(stock_reserved,0)-?),stock=COALESCE(stock,0)-? WHERE id=?").run(reserved, shipped, Number(line.product_id));
              if (movingOut && shipped > 0) db.prepare("INSERT INTO inventory_movements(product_id,movement_type,quantity,reference,notes,movement_date) VALUES(?,?,?,?,?,?)").run(Number(line.product_id), "Salida", shipped, oldShipment.code || `ENV-${oldShipment.id}`, `Salida del pedido ${oldShipment.order_id}`, new Date().toISOString());
            }
            d.stock_released_at = new Date().toISOString();
            d.stock_released_by = actor;
            db.prepare("UPDATE orders SET status=?,updated_at=? WHERE id=?").run(movingOut ? (d.status === "Entregado" ? "Entregado" : "Enviado") : "Cancelado", new Date().toISOString(), Number(oldShipment.order_id));
          }
        }
        if (t === "orders" && d.status) {
          const old = db.prepare("SELECT * FROM orders WHERE id=?").get(p[2]);
          if (
            old &&
            old.status !== d.status &&
            old.product_id &&
            old.quantity
          ) {
            if (d.status === "Enviado")
              db.prepare(
                "UPDATE products SET stock=stock-?,stock_reserved=MAX(0,COALESCE(stock_reserved,0)-?) WHERE id=?",
              ).run(
                Number(old.quantity),
                Number(old.quantity),
                Number(old.product_id),
              );
            if (d.status === "Enviado") {
              const existing = db
                .prepare("SELECT id FROM shipments WHERE order_id=?")
                .get(old.id);
              if (!existing)
                db.prepare(
                  "INSERT INTO shipments(code,order_id,client_id,client_name_snapshot,status,prepared_at,shipped_at,expected_delivery_at,address) VALUES(?,?,?,?,?,?,?,?,?)",
                ).run(
                  `ENV-${new Date().getFullYear()}-${String(Date.now()).slice(-5)}`,
                  old.id,
                  old.client_id,
                  db.prepare("SELECT name FROM clients WHERE id=?").get(Number(old.client_id))?.name || null,
                  "Enviado",
                  old.delivery_date
                    ? new Date(old.delivery_date).toISOString()
                    : new Date().toISOString(),
                  new Date().toISOString(),
                  old.delivery_date || null,
                  null,
                );
            } else if (d.status === "Preparado") {
              db.prepare(
                "UPDATE shipments SET status='Preparado',prepared_at=COALESCE(prepared_at,?) WHERE order_id=?",
              ).run(new Date().toISOString(), old.id);
            }
            if (d.status === "Cancelado")
              db.prepare(
                "UPDATE products SET stock_reserved=MAX(0,COALESCE(stock_reserved,0)-?) WHERE id=?",
              ).run(Number(old.quantity), Number(old.product_id));
          }
        }
        if (t === "orders") {
          const linkedShipment = db.prepare("SELECT id,delivery_window_start,delivery_window_end FROM shipments WHERE order_id=? ORDER BY id DESC LIMIT 1").get(p[2]);
          if (linkedShipment) {
            const currentOrder = db.prepare("SELECT client_id,collection_point_id,address,delivery_city,delivery_date,preparation_date,shipping_date,urgent FROM orders WHERE id=?").get(p[2]);
            const clientId = d.client_id ?? currentOrder?.client_id ?? null;
            const collectionPointId = Object.prototype.hasOwnProperty.call(d, "collection_point_id") ? d.collection_point_id : currentOrder?.collection_point_id ?? null;
            const client = clientId
              ? db.prepare("SELECT address,city,opening_time,closing_time,invoice_delivery_method FROM clients WHERE id=?").get(clientId)
              : null;
            const shippingLocation = collectionPointId
              ? db.prepare("SELECT address,opening_time,closing_time FROM collection_points WHERE id=? AND (client_id=? OR client_id IS NULL)").get(Number(collectionPointId), Number(clientId || 0))
              : null;
            const shipmentAddress = d.address !== undefined ? String(d.address || "").trim() : shippingLocation?.address || client?.address || currentOrder?.address || null;
            const shipmentCity = d.delivery_city !== undefined ? String(d.delivery_city || "").trim() : shippingLocation?.city || client?.city || currentOrder?.delivery_city || null;
          db.prepare("UPDATE shipments SET client_id=?,collection_point_id=?,preparation_date=?,urgent=?,expected_delivery_at=?,address=?,delivery_city=?,delivery_window_start=?,delivery_window_end=?,notes=?,driver_notes=?,invoice_delivery_method=? WHERE id=?").run(
              clientId,
              collectionPointId,
              d.preparation_date ?? currentOrder?.preparation_date ?? null,
              Number(d.urgent ?? currentOrder?.urgent ?? 0),
              d.delivery_date ?? d.shipping_date ?? currentOrder?.delivery_date ?? currentOrder?.shipping_date ?? null,
              shipmentAddress,
              shipmentCity,
              orderDeliveryWindowStart ?? shippingLocation?.opening_time ?? client?.opening_time ?? linkedShipment.delivery_window_start ?? null,
              orderDeliveryWindowEnd ?? shippingLocation?.closing_time ?? client?.closing_time ?? linkedShipment.delivery_window_end ?? null,
              d.loading_notes ?? d.notes ?? null,
              d.driver_notes ?? null,
              d.invoice_delivery_method ?? client?.invoice_delivery_method ?? "Pendiente de indicar",
              linkedShipment.id,
            );
          }
        }
        if (t === "orders" && (reopenPreparation || ["Bloqueado", "Pospuesto", "Cancelado"].includes(String(d.status || "")))) {
          const linked = db.prepare("SELECT id,status FROM shipments WHERE order_id=? ORDER BY id DESC LIMIT 1").get(p[2]);
          if (linked && reopenPreparation) {
            db.prepare("UPDATE shipments SET status='Pendiente',prepared_at=NULL,prepared_by=NULL,preparation_closed_at=NULL,preparation_closed_by=NULL,incidents='',updated_at=? WHERE id=?").run(new Date().toISOString(), linked.id);
            db.prepare("UPDATE order_lines SET prepared=0,prepared_quantity=0,preparation_status='Pendiente',updated_at=? WHERE order_id=?").run(new Date().toISOString(), p[2]);
          } else if (linked && ["Bloqueado", "Pospuesto", "Cancelado"].includes(String(d.status || ""))) {
            db.prepare("UPDATE shipments SET status=?,updated_at=? WHERE id=?").run(d.status, new Date().toISOString(), linked.id);
          }
        }
        if (t === "products") {
          const previous = db.prepare("SELECT * FROM products WHERE id=?").get(Number(p[2]));
          synchronizeProductPricing(d, previous);
          d.stock_min = d.stock_min === undefined ? Number(d.min_stock ?? previous?.min_stock ?? 0) : Number(d.stock_min || 0);
          if (d.warehouse_location !== undefined && String(d.warehouse_location || "").trim() !== String(previous?.warehouse_location || "").trim()) {
            const changedAt = new Date().toISOString();
            db.prepare("INSERT INTO product_location_history(product_id,previous_location,current_location,changed_by,changed_at,source) VALUES(?,?,?,?,?,?)").run(Number(p[2]), String(previous?.warehouse_location || ""), String(d.warehouse_location || "").trim().toUpperCase(), actor, changedAt, "Nota de carga");
            d.warehouse_location = String(d.warehouse_location || "").trim().toUpperCase();
            d.picking_order = d.picking_order === undefined ? Number(previous?.picking_order || 0) : d.picking_order;
          }
        }
        if (t === "shipments" && d.address !== undefined) {
          const existingShipment = db.prepare("SELECT order_id,client_id,collection_point_id,delivery_city FROM shipments WHERE id=?").get(Number(p[2]));
          const deliveryAddress = String(d.address || "").trim();
          const deliveryCity = d.delivery_city === undefined ? String(existingShipment?.delivery_city || "").trim() : String(d.delivery_city || "").trim();
          const deliveryLatitude = d.latitude === undefined || d.latitude === null || d.latitude === "" ? null : Number(d.latitude);
          const deliveryLongitude = d.longitude === undefined || d.longitude === null || d.longitude === "" ? null : Number(d.longitude);
          const deliveryGeocodedAt = String(d.geocoded_at || "").trim() || null;
          const deliveryGeocodingStatus = String(d.geocoding_status || "Pendiente").trim();
          const changedAt = new Date().toISOString();
          if (existingShipment?.collection_point_id) {
            db.prepare("UPDATE collection_points SET address=?,city=?,latitude=?,longitude=?,geocoded_at=?,geocoding_status=? WHERE id=?").run(deliveryAddress, deliveryCity, deliveryLatitude, deliveryLongitude, deliveryGeocodedAt, deliveryGeocodingStatus, Number(existingShipment.collection_point_id));
          }
          if (existingShipment?.order_id) {
            db.prepare("UPDATE orders SET address=?,delivery_city=?,updated_at=? WHERE id=?").run(deliveryAddress, deliveryCity, changedAt, Number(existingShipment.order_id));
          }
          if (updateClientAddress && existingShipment?.client_id) {
            if (hasColumn("clients", "updated_at")) {
              db.prepare("UPDATE clients SET address=?,city=?,latitude=?,longitude=?,geocoded_at=?,geocoding_status=?,updated_at=? WHERE id=?").run(deliveryAddress, deliveryCity, deliveryLatitude, deliveryLongitude, deliveryGeocodedAt, deliveryGeocodingStatus, changedAt, Number(existingShipment.client_id));
            } else {
              db.prepare("UPDATE clients SET address=?,city=?,latitude=?,longitude=?,geocoded_at=?,geocoding_status=? WHERE id=?").run(deliveryAddress, deliveryCity, deliveryLatitude, deliveryLongitude, deliveryGeocodedAt, deliveryGeocodingStatus, Number(existingShipment.client_id));
            }
          }
          recordAudit(actor, "PUT", `shipments/${Number(p[2])}`, "Cambio dirección de entrega", JSON.stringify({ order_id: existingShipment?.order_id || null, client_id: existingShipment?.client_id || null, collection_point_id: existingShipment?.collection_point_id || null, address: deliveryAddress, city: deliveryCity, update_client_address: updateClientAddress }));
          delete d.latitude;
          delete d.longitude;
          delete d.geocoded_at;
          delete d.geocoding_status;
        }
        const keys = Object.keys(d).filter((k) => k !== "id");
        db.prepare(
          `UPDATE ${t} SET ${keys.map((k) => k + "=?").join(",")} WHERE id=?`,
        ).run(...keys.map((k) => d[k]), p[2]);
        if (t === "purchase_orders" && purchaseOrderLinesToReplace) {
          const now = new Date().toISOString();
          db.prepare("UPDATE purchase_order_lines SET deleted=1,updated_at=? WHERE purchase_order_id=? AND CAST(COALESCE(deleted,0) AS INTEGER)=0").run(now, Number(p[2]));
          const insertLine = db.prepare("INSERT INTO purchase_order_lines(purchase_order_id,product_id,quantity,unit_cost,amount,quantity_unit,supplier_product_name,supplier_ref,supplier_alias_id,source_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
          for (const line of purchaseOrderLinesToReplace) insertLine.run(Number(p[2]), line.productId, line.quantity, line.unitCost, line.quantity * line.unitCost, line.quantityUnit, line.supplierProductName || null, line.supplierRef || null, line.supplierAliasId, line.sourceText || null, now, now);
          recordAudit(actor, "PUT", `purchase_orders/${Number(p[2])}`, "Editar líneas de pedido a proveedor", JSON.stringify({ lines: purchaseOrderLinesToReplace.length, amount: d.amount }));
        }
        if (t === "payments" && currentRecord.invoice_id) recalculateInvoicePaymentStatus(currentRecord.invoice_id, actor);
        if (t === "invoices" && String(d.status ?? currentRecord.status ?? "") === "Anulada") {
          syncOrderStatusFromInvoice(Number(p[2]));
          if (String(currentRecord.status || "") !== "Anulada") recordAudit(actor, "PUT", `invoices/${Number(p[2])}`, "Anular factura y liberar albaranes", JSON.stringify({ invoice_id: Number(p[2]), invoice_code: currentRecord.code }));
          invalidateReadCache("delivery_notes");
          invalidateReadCache("invoice_delivery_notes");
          invalidateReadCache("orders");
        }
        if (t === "invoices" && String(d.status ?? currentRecord.status ?? "Pendiente") !== "Anulada") {
          const totals = recalculateInvoiceTax(Number(p[2]), actor);
          if (totals) Object.assign(d, { amount: totals.amount, base_amount: totals.base_amount, vat_amount: totals.vat_amount, equivalence_surcharge_amount: totals.equivalence_surcharge_amount, equivalence_surcharge_breakdown: JSON.stringify(totals.equivalence_surcharge_breakdown || []) });
          recalculateInvoicePaymentStatus(Number(p[2]), actor);
        }
        if (t === "delivery_notes") {
          const deliveryNote = db.prepare("SELECT gtr_enabled FROM delivery_notes WHERE id=?").get(Number(p[2]));
          if (Number(deliveryNote?.gtr_enabled ?? 1) !== 0) appendGtrDeliveryLine(Number(p[2]));
          else removeGtrDeliveryLines(Number(p[2]));
          invalidateReadCache("delivery_note_lines");
          markCommercialDocumentPdfStale("delivery", Number(p[2]));
        }
        if (t === "order_lines" && normalizedLotAllocations) {
          db.prepare("DELETE FROM order_line_lots WHERE order_line_id=?").run(Number(p[2]));
          const insertLotAllocation = db.prepare("INSERT INTO order_line_lots(order_line_id,lot_id,lot_code,expiry_date,quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,?)");
          const now = new Date().toISOString();
          for (const allocation of normalizedLotAllocations) insertLotAllocation.run(Number(p[2]), allocation.lot_id, allocation.lot_code, allocation.expiry_date, allocation.quantity, now, now);
          invalidateReadCache("order_lines");
        }
        if (t === "shipments" && String(d.prepared_by || "").trim()) {
          const shipment = db.prepare("SELECT order_id FROM shipments WHERE id=?").get(Number(p[2]));
          if (shipment?.order_id) db.prepare("UPDATE orders SET prepared_by=?,updated_at=? WHERE id=?").run(String(d.prepared_by).trim(), d.updated_at, Number(shipment.order_id));
        }
        if (t === "products" && (d.cost_price !== undefined || d.unit_price !== undefined)) {
          const now = new Date().toISOString();
          db.prepare("INSERT INTO product_price_history(product_id,supplier_id,price_type,amount,valid_from,source,notes,created_at) VALUES(?,?,?,?,?,?,?,?)").run(Number(p[2]), d.primary_supplier_id || d.supplier_id || null, "Coste", Number(d.real_cost || d.cost_price || 0), now, actor, "Cambio de precio del producto", now);
          db.prepare("INSERT INTO product_price_history(product_id,price_type,amount,valid_from,source,notes,created_at) VALUES(?,?,?,?,?,?,?)").run(Number(p[2]), "Venta", Number(d.unit_price || 0), now, actor, "Cambio de tarifa principal", now);
        }
        if (t === "invoice_lines") {
          const line = db.prepare("SELECT invoice_id FROM invoice_lines WHERE id=?").get(Number(p[2]));
          if (line?.invoice_id) { recalculateInvoiceTax(line.invoice_id, actor); markInvoicePdfStale(line.invoice_id); }
        }
        if (t === "invoices") markInvoicePdfStale(Number(p[2]));
        if (t === "order_lines") {
          const line = db.prepare("SELECT order_id FROM order_lines WHERE id=?").get(Number(p[2]));
          if (line?.order_id) markCommercialDocumentPdfStale("order", line.order_id);
        }
        if (t === "quote_lines") {
          const line = db.prepare("SELECT quote_id FROM quote_lines WHERE id=?").get(Number(p[2]));
          if (line?.quote_id) markCommercialDocumentPdfStale("quote", line.quote_id);
        }
        if (t === "orders") {
          markCommercialDocumentPdfStale("order", Number(p[2]));
          const deliveryNote = ensureOrderDeliveryNote(Number(p[2]));
          if (deliveryNote) { try { await ensureCommercialDocumentPdf("delivery", deliveryNote.id, actor); } catch {} }
        }
        if (t === "quotes") markCommercialDocumentPdfStale("quote", Number(p[2]));
        return send(res, 200, { id: Number(p[2]), ...d });
      }
      return send(res, 405, { error: "Método no permitido" });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
// En producción las tareas se disparan mediante el cron del proveedor. Mantener
// un temporizador por instancia serverless duplica ejecuciones y consume CPU.
// Se conserva únicamente para el servidor local, donde no existe cron externo.
const hostedRuntime = process.env.VERCEL === "1" || process.env.NETLIFY === "true" || process.env.NETLIFY === "1";
if (!hostedRuntime && process.env.ENABLE_BACKGROUND_SCHEDULER !== "0") {
  const schedulerTimer = setInterval(runScheduledTasks, 30000);
  schedulerTimer.unref?.();
}
