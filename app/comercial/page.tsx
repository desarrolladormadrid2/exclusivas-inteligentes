"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import { ListFilterHeader } from "../components/ListPrimitives";
import { APP_VERSION } from "../version";

type View = "inicio" | "pedido" | "pedidos" | "clientes" | "cliente" | "visitas";
type User = { username?: string; role?: string };
type Line = { product_id: number; name: string; quantity: number; quantity_requested: number; quantity_unit: "unidad" | "caja" | "palet"; units_factor: number; unit_price: number; real_cost: number; min_margin_percent: number; target_margin: string };

const STATUS_DONE = ["Cancelado", "Entregado", "Enviado", "En reparto"];

function today() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatDate(value: unknown) {
  const raw = String(value || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return "—";
  const [year, month, day] = raw.split("-");
  return `${day}/${month}/${year}`;
}

function euro(value: number) {
  return value.toLocaleString("es-ES", { style: "currency", currency: "EUR" });
}

function unitLabel(value: Line["quantity_unit"], quantity: number) {
  if (quantity === 1) return value;
  if (value === "palet") return "palés";
  if (value === "caja") return "cajas";
  return "unidades";
}

function searchMatches(value: unknown, query: string) {
  return String(value || "").toLocaleLowerCase("es").includes(query.trim().toLocaleLowerCase("es"));
}

function statusKey(value: unknown) {
  return String(value || "").toLocaleLowerCase("es").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

async function readList(resource: string) {
  const profile = resource === "products" ? "&profile=order" : "";
  const response = await fetch(`/api/${resource}?view=lookup&limit=2000${profile}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`No se ha podido cargar ${resource}.`);
  const data = await response.json();
  return Array.isArray(data) ? data : [];
}

export default function ComercialPage() {
  const [view, setView] = useState<View>("inicio");
  const [menuOpen, setMenuOpen] = useState(false);
  const [user, setUser] = useState<User>({ username: "Usuario", role: "comercial" });
  const [clients, setClients] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [points, setPoints] = useState<any[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [clientSearch, setClientSearch] = useState("");
  const [showClientPicker, setShowClientPicker] = useState(false);
  const [selectedClientId, setSelectedClientId] = useState("");
  const [recurrentItems, setRecurrentItems] = useState<any[]>([]);
  const [recurrentDrafts, setRecurrentDrafts] = useState<Record<number, { quantity: string; unit: Line["quantity_unit"] }>>({});
  const [recurrentLoading, setRecurrentLoading] = useState(false);
  const [recurrentError, setRecurrentError] = useState("");
  const [recurrentFeedback, setRecurrentFeedback] = useState("");
  const [recurrentRetry, setRecurrentRetry] = useState(0);
  const [deliveryDate, setDeliveryDate] = useState(() => today());
  const [address, setAddress] = useState("");
  const [pointId, setPointId] = useState("");
  const [loadingNotes, setLoadingNotes] = useState("");
  const [driverNotes, setDriverNotes] = useState("");
  const [productSearch, setProductSearch] = useState("");
  const [selectedProduct, setSelectedProduct] = useState<any>(null);
  const [quantity, setQuantity] = useState(1);
  const [quantityUnit, setQuantityUnit] = useState<Line["quantity_unit"]>("unidad");
  const [cart, setCart] = useState<Line[]>([]);
  const [editingPriceKey, setEditingPriceKey] = useState("");
  const [minimumPriceVisibility, setMinimumPriceVisibility] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [clientListSearch, setClientListSearch] = useState("");
  const [orderListSearch, setOrderListSearch] = useState("");
  const [orderClientFilter, setOrderClientFilter] = useState("");
  const [orderFromDate, setOrderFromDate] = useState("");
  const [orderToDate, setOrderToDate] = useState("");
  const [orderStatusFilter, setOrderStatusFilter] = useState("");
  const [orderBillingFilter, setOrderBillingFilter] = useState("");
  const [selectedOrder, setSelectedOrder] = useState<any>(null);
  const [selectedOrderLines, setSelectedOrderLines] = useState<any[]>([]);
  const [orderDetailLoading, setOrderDetailLoading] = useState(false);

  const actor = user.username || "Usuario local";
  const selectedClient = clients.find((client) => String(client.id) === selectedClientId);
  const clientConditionItems = [
    selectedClient?.payment_terms && `Pago: ${selectedClient.payment_terms}`,
    selectedClient?.weekly_closed_day && `Día de cierre: ${selectedClient.weekly_closed_day}`,
    selectedClient?.opening_time && `Abre: ${selectedClient.opening_time}`,
    selectedClient?.closing_time && `Cierra: ${selectedClient.closing_time}`,
    selectedClient?.invoice_delivery_method && `Entrega de factura: ${selectedClient.invoice_delivery_method}`,
    selectedClient?.special_conditions,
  ].map((value) => String(value || "").trim()).filter(Boolean);
  const clientNotes = String(selectedClient?.notes || "").trim();
  const clientPoints = points.filter((point) => Number(point.client_id) === Number(selectedClientId));
  const clientMatches = useMemo(() => clients.filter((client) => searchMatches(`${client.name} ${client.city} ${client.phone} ${client.email}`, clientSearch)).slice(0, 8), [clients, clientSearch]);
  const pickerClients = useMemo(() => clients.filter((client) => searchMatches(`${client.name} ${client.city} ${client.phone} ${client.email}`, clientSearch)), [clients, clientSearch]);
  const productMatches = useMemo(() => products.filter((product) => searchMatches(`${product.name} ${product.sku} ${product.barcode} ${product.brand} ${product.format}`, productSearch)).slice(0, 8), [products, productSearch]);
  const filteredClients = useMemo(() => clients.filter((client) => searchMatches(`${client.name} ${client.city} ${client.phone}`, clientListSearch)).slice(0, 40), [clients, clientListSearch]);
  const filteredOrders = useMemo(() => orders.filter((order) => {
    const client = clients.find((item) => Number(item.id) === Number(order.client_id));
    const delivery = String(order.delivery_date || order.created_at || "").slice(0, 10);
    const billing = String(order.billing_status || "Sin facturar").toLowerCase().includes("fact") ? "Facturado" : "Sin facturar";
    return searchMatches(`${order.code} ${client?.name || ""} ${order.status || ""} ${order.notes || ""} ${order.loading_notes || ""} ${order.driver_notes || ""}`, orderListSearch)
      && (!orderClientFilter || String(order.client_id) === orderClientFilter)
      && (!orderFromDate || delivery >= orderFromDate)
      && (!orderToDate || delivery <= orderToDate)
      && (!orderStatusFilter || String(order.status || "Pendiente") === orderStatusFilter)
      && (!orderBillingFilter || billing === orderBillingFilter);
  }), [clients, orders, orderListSearch, orderClientFilter, orderFromDate, orderToDate, orderStatusFilter, orderBillingFilter]);
  const clientOrderHistory = useMemo(() => orders
    .filter((order) => Number(order.client_id) === Number(selectedClientId))
    .sort((a, b) => Date.parse(String(b.order_date || b.created_at || "")) - Date.parse(String(a.order_date || a.created_at || "")))
    .slice(0, 100), [orders, selectedClientId]);
  const pendingOrders = orders.filter((order) => !STATUS_DONE.includes(String(order.status || "")));
  const todayOrders = orders.filter((order) => String(order.delivery_date || order.created_at || "").slice(0, 10) === today());
  const total = cart.reduce((sum, line) => sum + line.quantity * line.unit_price, 0);
  const invalidMarginLines = cart.filter((line) => {
    const floor = line.real_cost > 0 && line.min_margin_percent > 0 ? line.real_cost / (1 - Math.min(99.99, line.min_margin_percent) / 100) : 0;
    return floor > 0 && line.unit_price + 0.000001 < floor;
  });

  async function loadData() {
    setLoading(true);
    setError("");
    const [clientResult, productResult, pointResult, orderResult] = await Promise.allSettled([
      readList("clients"),
      readList("products"),
      readList("collection_points"),
      readList("orders"),
    ]);
    if (clientResult.status === "fulfilled") setClients(clientResult.value);
    if (productResult.status === "fulfilled") setProducts(productResult.value);
    if (pointResult.status === "fulfilled") setPoints(pointResult.value);
    if (orderResult.status === "fulfilled") setOrders(orderResult.value);
    const failedResources = [
      clientResult.status === "rejected" ? "clientes" : "",
      productResult.status === "rejected" ? "productos" : "",
      pointResult.status === "rejected" ? "ubicaciones" : "",
      orderResult.status === "rejected" ? "pedidos" : "",
    ].filter(Boolean);
    if (failedResources.length) {
      setError(`No se han podido cargar ${failedResources.join(", ")}. Puedes reintentar.`);
    }
    setLoading(false);
  }

  async function openOrderDetail(order: any) {
    setSelectedOrder({ ...order });
    setSelectedOrderLines([]);
    setOrderDetailLoading(true);
    try {
      const [orderResponse, linesResponse] = await Promise.all([
        fetch(`/api/orders/${order.id}`, { cache: "no-store" }),
        fetch(`/api/order_lines?view=lookup&order_ids=${encodeURIComponent(String(order.id))}`, { cache: "no-store" }),
      ]);
      const detailBody = orderResponse.ok ? await orderResponse.json().catch(() => order) : order;
      const detail = Array.isArray(detailBody) ? detailBody.find((item: any) => Number(item.id) === Number(order.id)) || order : detailBody?.data || detailBody || order;
      const lineRows = linesResponse.ok ? await linesResponse.json().catch(() => []) : [];
      setSelectedOrder({ ...order, ...detail });
      setSelectedOrderLines((Array.isArray(lineRows) ? lineRows : []).filter((line: any) => Number(line.order_id) === Number(order.id)).map((line: any) => ({
        ...line,
        product_name: products.find((product) => Number(product.id) === Number(line.product_id))?.name || `Producto #${line.product_id}`,
      })));
    } catch {
      setMessage("No se ha podido cargar el detalle del pedido.");
    } finally {
      setOrderDetailLoading(false);
    }
  }

  async function saveOrderDetail(changes: any) {
    if (!selectedOrder?.id) return;
    const response = await fetch(`/api/orders/${selectedOrder.id}`, { method: "PUT", headers: { "Content-Type": "application/json", "X-Actor": actor }, body: JSON.stringify({ ...selectedOrder, ...changes }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "No se ha podido actualizar el pedido.");
    setSelectedOrder((current: any) => ({ ...current, ...body }));
    setOrders((current) => current.map((item) => Number(item.id) === Number(body.id) ? { ...item, ...body } : item));
    setMessage(`Pedido ${body.code || selectedOrder.code || selectedOrder.id} actualizado correctamente.`);
  }

  async function changeOrderStatus(status: string) {
    await saveOrderDetail({ status });
  }

  async function convertOrderDocument(type: "invoice" | "delivery") {
    if (!selectedOrder?.id) return;
    const response = await fetch(`/api/orders/convert-${type}/${selectedOrder.id}`, { method: "POST", headers: { "X-Actor": actor } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `No se ha podido generar el ${type === "invoice" ? "factura" : "albarán"}.`);
    setMessage(`${type === "invoice" ? "Factura" : "Albarán"} ${body.code || "generado"} correctamente.`);
    await loadData();
    const refreshed = await fetch(`/api/orders/${selectedOrder.id}`, { cache: "no-store" });
    if (refreshed.ok) setSelectedOrder((await refreshed.json().catch(() => selectedOrder)) || selectedOrder);
  }

  async function recordOrderPayment(values: { amount: number; method: string; payment_date: string; reference: string }) {
    const invoiceId = Number(selectedOrder?.collection_invoice_id || 0);
    if (!invoiceId) throw new Error("Este pedido aún no tiene factura. Genérala antes de registrar el cobro.");
    const response = await fetch("/api/payments", { method: "POST", headers: { "Content-Type": "application/json", "X-Actor": actor }, body: JSON.stringify({ invoice_id: invoiceId, amount: values.amount, method: values.method, payment_date: values.payment_date, reference: values.reference || null, notes: `Cobro del pedido ${selectedOrder.code || selectedOrder.id}`, created_by: actor }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "No se ha podido registrar el cobro.");
    setMessage(`Cobro de ${euro(values.amount)} registrado para la factura ${selectedOrder.collection_invoice_code || ""}.`);
    await loadData();
    const refreshed = await fetch(`/api/orders/${selectedOrder.id}`, { cache: "no-store" });
    if (refreshed.ok) {
      const refreshedBody = await refreshed.json().catch(() => ({}));
      setSelectedOrder((current: any) => ({ ...current, ...refreshedBody }));
    }
  }

  useEffect(() => {
    try {
      const raw = localStorage.getItem("excluvas.session") || sessionStorage.getItem("excluvas.session");
      if (raw) setUser(JSON.parse(raw));
    } catch {}
    void loadData();
  }, []);

  function openView(next: View) {
    setView(next);
    setMenuOpen(false);
    setMessage("");
    setError("");
  }

  function chooseClient(client: any) {
    const changedClient = String(client.id) !== selectedClientId;
    setSelectedClientId(String(client.id));
    setClientSearch(client.name || "");
    const matchingPoints = points.filter((point) => Number(point.client_id) === Number(client.id));
    const onlyPoint = matchingPoints.length === 1 ? matchingPoints[0] : null;
    setAddress(onlyPoint?.address || client.address || "");
    setPointId(onlyPoint ? String(onlyPoint.id) : "");
    setShowClientPicker(false);
    if (changedClient) {
      setRecurrentItems([]);
      setCart([]);
      setRecurrentFeedback("");
      setProductSearch("");
      setSelectedProduct(null);
    }
  }

  useEffect(() => {
    if (!selectedClientId || pointId || clientPoints.length !== 1) return;
    const onlyPoint = clientPoints[0];
    setPointId(String(onlyPoint.id));
    setAddress(onlyPoint.address || selectedClient?.address || "");
  }, [selectedClientId, points, pointId, selectedClient?.address]);

  useEffect(() => {
    if (!selectedClientId) { setRecurrentItems([]); return; }
    let active = true;
    setRecurrentLoading(true);
    setRecurrentError("");
    fetch(`/api/customer_recurrent_items?client_id=${encodeURIComponent(selectedClientId)}`, { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json().catch(() => []);
        if (!response.ok) throw new Error(body.error || "No se han podido consultar los productos habituales.");
        if (active) {
          const items = Array.isArray(body) ? body : [];
          setRecurrentItems(items);
          setRecurrentDrafts(Object.fromEntries(items.map((item: any) => [Number(item.product_id), { quantity: String(Math.max(1, Number(item.last_quantity_requested || item.suggested_units || 1))), unit: (["unidad", "caja", "palet"].includes(String(item.last_quantity_unit)) ? item.last_quantity_unit : "unidad") as Line["quantity_unit"] }])));
        }
      })
      .catch((error) => { if (active) { setRecurrentItems([]); setRecurrentError(error instanceof Error ? error.message : "No se pudo consultar el historial del cliente."); } })
      .finally(() => { if (active) setRecurrentLoading(false); });
    return () => { active = false; };
  }, [selectedClientId, recurrentRetry]);

  function choosePoint(point: any) {
    if (!point) return;
    setPointId(String(point.id));
    setAddress(point.address || address);
  }

  function unitFactor(product: any, unit: Line["quantity_unit"]) {
    if (unit === "caja") return Math.max(1, Number(product?.units_per_case || 1));
    if (unit === "palet") return Math.max(1, Number(product?.units_per_pallet || Number(product?.units_per_case || 1) * 10));
    return 1;
  }

  function addLine() {
    if (!selectedProduct || quantity < 1) return;
    const factor = unitFactor(selectedProduct, quantityUnit);
    const requested = Math.max(1, Number(quantity));
    setCart((current) => {
      const existing = current.find((line) => line.product_id === selectedProduct.id && line.quantity_unit === quantityUnit && line.units_factor === factor);
      if (existing) return current.map((line) => line === existing ? { ...line, quantity_requested: line.quantity_requested + requested, quantity: line.quantity + requested * factor } : line);
      return [...current, { product_id: Number(selectedProduct.id), name: selectedProduct.name, quantity: requested * factor, quantity_requested: requested, quantity_unit: quantityUnit, units_factor: factor, unit_price: Number(selectedProduct.unit_price || 0), real_cost: Number(selectedProduct.real_cost || selectedProduct.cost_price || 0), min_margin_percent: Number(selectedProduct.min_margin_percent || 0), target_margin: "" }];
    });
    setSelectedProduct(null);
    setProductSearch("");
    setQuantity(1);
  }

  function addRecurrentItem(item: any) {
    const product = products.find((candidate) => Number(candidate.id) === Number(item.product_id));
    if (!product) { setError(`${item.name}: el producto ya no está disponible en el catálogo.`); return; }
    const draft = recurrentDrafts[Number(item.product_id)];
    const unit = draft?.unit || (["unidad", "caja", "palet"].includes(String(item.last_quantity_unit)) ? item.last_quantity_unit : "unidad") as Line["quantity_unit"];
    const historicalFactor = Number(item.last_units_factor || 0);
    const factor = unit === item.last_quantity_unit && historicalFactor > 0 ? historicalFactor : unitFactor(product, unit);
    const requested = Math.max(1, Number(draft?.quantity || item.last_quantity_requested || item.suggested_units || 1));
    const existing = cart.find((line) => line.product_id === Number(product.id) && line.quantity_unit === unit && line.units_factor === factor);
    const nextQuantity = Number(existing?.quantity_requested || 0) + requested;
    const nextLineCount = cart.length + (existing ? 0 : 1);
    setCart((current) => {
      const currentLine = current.find((line) => line.product_id === Number(product.id) && line.quantity_unit === unit && line.units_factor === factor);
      if (currentLine) return current.map((line) => line === currentLine ? { ...line, quantity_requested: line.quantity_requested + requested, quantity: line.quantity + requested * factor } : line);
      return [...current, { product_id: Number(product.id), name: product.name, quantity: requested * factor, quantity_requested: requested, quantity_unit: unit, units_factor: factor, unit_price: Number(product.unit_price || 0), real_cost: Number(product.real_cost || product.cost_price || 0), min_margin_percent: Number(product.min_margin_percent || 0), target_margin: "" }];
    });
    setRecurrentFeedback(`${product.name}: ${nextQuantity} ${unitLabel(unit, nextQuantity)} en el pedido. Pulsa «Revisar pedido (${nextLineCount})» arriba para continuar.`);
    setError("");
  }

  async function submitOrder(event: FormEvent) {
    event.preventDefault();
    if (!selectedClientId || !address.trim() || !deliveryDate || !cart.length) {
      setError("Completa cliente, dirección de entrega, fecha y al menos una línea de producto.");
      return;
    }
    if (invalidMarginLines.length) {
      setError(`Revisa el precio de ${invalidMarginLines.map((line) => line.name).join(", ")}: está por debajo del margen mínimo permitido.`);
      return;
    }
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Actor": actor },
        body: JSON.stringify({
          code: `COM-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`,
          client_id: Number(selectedClientId),
          collection_point_id: pointId ? Number(pointId) : null,
          address,
          delivery_date: deliveryDate,
          preparation_date: deliveryDate,
          status: "Nuevo",
          created_by: actor,
          loading_notes: loadingNotes,
          driver_notes: driverNotes,
          amount: total,
          lines: cart.map((line) => ({ product_id: line.product_id, quantity: line.quantity, quantity_requested: line.quantity_requested, quantity_unit: line.quantity_unit, units_factor: line.units_factor, unit_price: line.unit_price, amount: line.quantity * line.unit_price, vat: 21 })),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "No se ha podido guardar el pedido.");
      setMessage(`Pedido ${body.code || body.id || "nuevo"} creado correctamente.`);
      setCart([]);
      setLoadingNotes("");
      setDriverNotes("");
      await loadData();
      setView("pedidos");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "No se ha podido guardar el pedido.");
    } finally {
      setSaving(false);
    }
  }

  function logout() {
    localStorage.removeItem("excluvas.session");
    sessionStorage.removeItem("excluvas.session");
    window.location.reload();
  }

  return <main className="commercial-tablet-shell">
    <header className="commercial-tablet-topbar">
      <a className="commercial-tablet-brand" href="/pwa" aria-label="Cambiar de acceso operativo"><span>E</span><div><b>Exclusivas</b><small>Ruta comercial</small></div></a>
      <span className="commercial-tablet-status"><i /> CRM conectado</span>
      <button type="button" className={`commercial-menu-button${menuOpen ? " open" : ""}`} onClick={() => setMenuOpen((open) => !open)} aria-expanded={menuOpen} aria-label={menuOpen ? "Cerrar menú" : "Abrir menú"}><span /><span /><span /></button>
    </header>

    {menuOpen && <div className="commercial-tablet-menu" role="dialog" aria-label="Menú comercial">
      <div className="commercial-menu-user"><b>{user.username || "Usuario"}</b><small>{user.role === "admin" ? "Administrador" : "Comercial"}</small></div>
      <nav className="commercial-menu-links" aria-label="Secciones comerciales">
        {([["inicio", "Inicio", "Resumen de la ruta"], ["pedido", "Nuevo pedido", "Registrar una visita"], ["pedidos", "Mis pedidos", "Seguimiento y facturación"], ["clientes", "Clientes", "Ficha y contacto"], ["visitas", "Visitas", "Direcciones y actividad"]] as Array<[View, string, string]>).map(([key, label, hint]) => <button type="button" key={key} className={view === key ? "active" : ""} onClick={() => openView(key)}><b>{label}</b><small>{hint}</small><span>›</span></button>)}
      </nav>
      {user.role === "admin" && <a className="commercial-crm-link" href="/crm" target="_blank" rel="noreferrer">Abrir CRM completo <span>↗</span></a>}
      <div className="commercial-menu-footer"><button type="button" onClick={logout}>Cerrar sesión</button><small>v{APP_VERSION} · Producción</small></div>
    </div>}

    <section className="commercial-tablet-content">
      {loading && <div className="commercial-loading" role="status"><span className="loading-spinner" />Cargando datos de la ruta…</div>}
      {error && <div className="commercial-error" role="alert">{error}<button type="button" onClick={() => void loadData()}>Reintentar</button></div>}
      {message && <div className="commercial-message" role="status">{message}</div>}

      {view === "inicio" && <section className="commercial-shortcuts"><p className="eyebrow">ACCESOS RÁPIDOS</p><h2>¿Qué necesitas hacer?</h2><div><button type="button" onClick={() => openView("pedido")}><b>＋ Crear un pedido</b><span>Selecciona cliente, productos y entrega</span></button><button type="button" onClick={() => openView("clientes")}><b>⌕ Buscar un cliente</b><span>Consulta sus datos y prepara un pedido</span></button><button type="button" onClick={() => openView("visitas")}><b>⌖ Preparar una visita</b><span>Revisa direcciones y contactos de la ruta</span></button></div></section>}

      {view === "cliente" && selectedClient && <section className="commercial-client-detail"><div className="commercial-client-detail-main"><p className="eyebrow">FICHA DEL CLIENTE</p><h1>{selectedClient.name || "Cliente"}</h1><p>{[selectedClient.address, selectedClient.city].filter(Boolean).join(" · ") || "Dirección no indicada"}</p><small>{selectedClient.contact ? `Contacto: ${selectedClient.contact} · ` : ""}{selectedClient.phone || "Sin teléfono"}{selectedClient.email ? ` · ${selectedClient.email}` : ""}{Number(selectedClient.pending_invoice_total || 0) > 0 ? ` · Pendiente de cobro: ${euro(Number(selectedClient.pending_invoice_total))}` : ""}</small></div><div className="commercial-client-detail-actions"><button type="button" className="commercial-secondary-action" onClick={() => openView("clientes")}>← Clientes</button><button type="button" className="commercial-primary-action" onClick={() => openView("pedido")}>{cart.length ? `Revisar pedido (${cart.length})` : "Crear pedido"}</button></div></section>}
      {view === "pedido" && <section className="commercial-client-pick-card"><div><p className="eyebrow">CLIENTE DE LA VISITA</p><b>{selectedClient?.name || "Todavía no has seleccionado un cliente"}</b><small>{selectedClient ? `${selectedClient.contact ? `Contacto: ${selectedClient.contact} · ` : ""}${selectedClient.city || "Ciudad no indicada"} · ${selectedClient.phone || "Sin teléfono"}${selectedClient.email ? ` · ${selectedClient.email}` : ""}${Number(selectedClient.pending_invoice_total || 0) > 0 ? ` · Pendiente de cobro: ${euro(Number(selectedClient.pending_invoice_total))}` : ""}` : "Elige un cliente para consultar sus pedidos habituales."}</small></div>{selectedClient && <div className="commercial-client-contact-links">{selectedClient.phone && <a href={`tel:${String(selectedClient.phone).replace(/[^\d+]/g, "")}`}>Llamar</a>}{selectedClient.email && <a href={`mailto:${selectedClient.email}`}>Enviar correo</a>}</div>}<button type="button" className="commercial-primary-action" onClick={() => { setClientSearch(""); setShowClientPicker(true); }}>{selectedClient ? "Cambiar cliente" : "Seleccionar cliente"}</button></section>}
      {view === "pedido" && showClientPicker && <div className="commercial-picker-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowClientPicker(false); }}><section className="commercial-picker" role="dialog" aria-modal="true" aria-label="Seleccionar cliente"><header><div><p className="eyebrow">CARTERA COMERCIAL</p><h2>Seleccionar cliente</h2></div><button type="button" onClick={() => setShowClientPicker(false)} aria-label="Cerrar">×</button></header><label>Buscar por nombre, ciudad, teléfono o correo<input autoFocus value={clientSearch} onChange={(event) => setClientSearch(event.target.value)} placeholder="Escribe para filtrar clientes…" /></label><div className="commercial-picker-list">{pickerClients.slice(0, 100).map((client) => <button type="button" key={client.id} onClick={() => chooseClient(client)}><b>{client.name}</b><span>{client.city || "Ciudad no indicada"} · {client.phone || "Sin teléfono"}</span>{Number(client.pending_invoice_total || 0) > 0 && <small>Pendiente de cobro: {euro(Number(client.pending_invoice_total))}</small>}</button>)}{!pickerClients.length && <p className="commercial-empty">No hay clientes que coincidan con la búsqueda.</p>}{pickerClients.length > 100 && <p className="commercial-empty">Hay más resultados; escribe parte del nombre para acotar la lista.</p>}</div></section></div>}
      {(view === "pedido" || view === "cliente") && selectedClientId && <section className="commercial-recurrent-card"><div className="commercial-recurrent-head"><div><p className="eyebrow">HISTORIAL DEL CLIENTE</p><h2>{view === "cliente" ? "Artículos recurrentes" : "Lo que suele pedir"}</h2></div><span>{recurrentLoading ? "Consultando…" : `${recurrentItems.length} ${recurrentItems.length === 1 ? "producto" : "productos"}`}</span></div>{recurrentFeedback && <p className="commercial-recurrent-feedback" role="status">{recurrentFeedback}</p>}{recurrentLoading ? <p className="commercial-empty">Cargando sus pedidos anteriores…</p> : recurrentError ? <div className="commercial-recurrent-error" role="alert"><span>{recurrentError}</span><button type="button" className="commercial-secondary-action" onClick={() => setRecurrentRetry((value) => value + 1)}>Reintentar</button></div> : recurrentItems.length ? <div className="commercial-recurrent-list">{recurrentItems.map((item) => { const draft = recurrentDrafts[Number(item.product_id)] || { quantity: String(item.last_quantity_requested || item.suggested_units || 1), unit: (item.last_quantity_unit || "unidad") as Line["quantity_unit"] }; const product = products.find((candidate) => Number(candidate.id) === Number(item.product_id)); const availableStock = Math.max(0, Number(product?.stock || 0) - Number(product?.stock_reserved || 0)); return <article key={item.product_id}><div><b>{item.name}</b><small>{item.order_count} pedidos · Último {formatDate(item.last_order_date)} · Última cantidad: {item.last_quantity_requested || item.suggested_units} {item.last_quantity_unit || "unidad"} · Último precio: {euro(Number(item.unit_price || 0))} · Disponible: {availableStock}</small></div><strong>{euro(Number(product?.unit_price || 0))}</strong><label>Unidades<input type="number" min="1" aria-label={`Cantidad de ${item.name}`} value={draft.quantity} onChange={(event) => setRecurrentDrafts((current) => ({ ...current, [Number(item.product_id)]: { ...draft, quantity: event.target.value } }))} /></label><label>Formato<select aria-label={`Formato de ${item.name}`} value={draft.unit} onChange={(event) => setRecurrentDrafts((current) => ({ ...current, [Number(item.product_id)]: { ...draft, unit: event.target.value as Line["quantity_unit"] } }))}><option value="unidad">Unidades</option><option value="caja">Cajas</option><option value="palet">Palés</option></select></label><button type="button" className="commercial-secondary-action" onClick={() => addRecurrentItem(item)}>Añadir al pedido</button></article>; })}</div> : <p className="commercial-empty">Aún no hay líneas de pedidos anteriores para este cliente. Puedes buscar cualquier producto del catálogo más abajo.</p>}</section>}
      {view === "cliente" && selectedClient && <section className="commercial-client-conditions"><div><p className="eyebrow">CONDICIONES Y NOTAS</p><h2>Condiciones del cliente</h2></div>{clientConditionItems.length || clientNotes ? <div className="commercial-client-condition-list">{clientConditionItems.map((item, index) => <span key={index}>{item}</span>)}{clientNotes && <p><b>Nota del cliente:</b> {clientNotes}</p>}</div> : <p className="commercial-empty">No hay condiciones especiales ni notas registradas para este cliente.</p>}</section>}
      {view === "cliente" && selectedClientId && <section className="commercial-client-orders"><div className="commercial-client-orders-head"><div><p className="eyebrow">ACTIVIDAD COMERCIAL</p><h2>Historial de pedidos</h2></div><span>{clientOrderHistory.length} {clientOrderHistory.length === 1 ? "pedido" : "pedidos"}</span></div>{clientOrderHistory.length ? <div className="commercial-client-order-list">{clientOrderHistory.map((order) => { const collectionStatus = String(order.collection_status || "Sin factura"); const orderNotes = [...new Set([order.notes, order.loading_notes, order.driver_notes].map((note) => String(note || "").trim()).filter(Boolean))].join(" · "); const paid = Number(order.collection_paid_amount || 0); const outstanding = Number(order.collection_outstanding_amount || 0); const paymentMethods = String(order.collection_payment_methods || "").trim(); return <article key={order.id}><div className="commercial-client-order-main"><b>{order.code || `Pedido #${order.id}`}</b><small>Pedido {formatDate(order.order_date || order.created_at)}{order.delivery_date ? ` · Entrega ${formatDate(order.delivery_date)}` : ""}</small><small className="commercial-client-order-notes">{orderNotes ? `Notas: ${orderNotes}` : "Sin notas en este pedido"}</small>{order.collection_invoice_code && <><small>Factura {order.collection_invoice_code} · {euro(paid)} cobrado · {euro(outstanding)} pendiente</small>{paymentMethods && <small>Forma de cobro: {paymentMethods}</small>}</>}</div><div className="commercial-client-order-status"><span className={`commercial-status ${statusKey(order.status || "Pendiente")}`}>{order.status || "Pendiente"}</span><span className={`commercial-collection-badge ${statusKey(collectionStatus)}`}>Cobro: {collectionStatus}</span></div><strong>{euro(Number(order.amount || 0))}</strong><button type="button" className="commercial-secondary-action" onClick={() => void openOrderDetail(order)}>Ver pedido</button></article>; })}</div> : <p className="commercial-empty">Este cliente todavía no tiene pedidos registrados.</p>}</section>}
      {view === "inicio" && <section className="commercial-dashboard">
        <div className="commercial-welcome"><div><p className="eyebrow">VISTA COMERCIAL · TABLET</p><h1>Hola, {user.username || "equipo"}</h1><p>Todo lo que necesitas para gestionar la ruta desde una sola pantalla.</p></div><button type="button" className="commercial-primary-action" onClick={() => openView("pedido")}>＋ Crear pedido</button></div>
        <div className="commercial-kpis"><article><small>PEDIDOS ABIERTOS</small><strong>{pendingOrders.length}</strong><span>pendientes de completar</span></article><article><small>ENTREGAS DE HOY</small><strong>{todayOrders.length}</strong><span>en la ruta de hoy</span></article><article><small>CLIENTES</small><strong>{clients.length}</strong><span>disponibles para visitar</span></article><article><small>PRODUCTOS</small><strong>{products.length}</strong><span>en el catálogo</span></article></div>
        <div className="commercial-dashboard-grid"><section className="commercial-panel"><div className="commercial-panel-head"><div><p className="eyebrow">SEGUIMIENTO</p><h2>Últimos pedidos</h2></div><button type="button" onClick={() => openView("pedidos")}>Ver todos</button></div>{orders.slice(0, 5).map((order) => <OrderRow key={order.id} order={order} clients={clients} onOpen={() => void openOrderDetail(order)} />)}{!orders.length && <p className="commercial-empty">Aún no hay pedidos para mostrar.</p>}</section><section className="commercial-panel commercial-quick-panel"><p className="eyebrow">ACCESOS RÁPIDOS</p><h2>¿Qué necesitas hacer?</h2><button type="button" onClick={() => openView("pedido")}><b>Crear un pedido</b><span>Cliente, productos y entrega <i>›</i></span></button><button type="button" onClick={() => openView("clientes")}><b>Buscar un cliente</b><span>Consulta sus datos y dirección <i>›</i></span></button><button type="button" onClick={() => openView("visitas")}><b>Preparar una visita</b><span>Revisa las direcciones de tu ruta <i>›</i></span></button></section></div>
      </section>}

      {view === "pedido" && <section className="commercial-order-view"><div className="commercial-section-head"><div><p className="eyebrow">NUEVO PEDIDO</p><h1>Registrar pedido</h1><p>Añade lo que pide el cliente y confirma cómo y cuándo se entrega.</p></div><button type="button" className="commercial-secondary-action" onClick={() => openView("inicio")}>← Volver</button></div><form className="commercial-order-form" onSubmit={submitOrder}><section className="commercial-form-card"><div className="commercial-form-title"><span>2</span><div><h2>Cliente y entrega</h2><p>Revisa el destino y la fecha; las notas son opcionales.</p></div></div><label>Cliente *<input value={clientSearch} onChange={(event) => { setClientSearch(event.target.value); setSelectedClientId(""); setPointId(""); }} placeholder="Buscar por nombre, ciudad o teléfono…" autoComplete="off" />{clientSearch && !selectedClient && <div className="commercial-suggestions">{clientMatches.length ? clientMatches.map((client) => <button type="button" key={client.id} onClick={() => chooseClient(client)}><b>{client.name}</b><small>{client.city || "Madrid"} · {client.phone || "Sin teléfono"}</small></button>) : <span>No hay clientes que coincidan.</span>}</div>}</label>{selectedClient && <div className="commercial-selected-client"><b>{selectedClient.name}</b><span>{selectedClient.city || "Madrid"} · {selectedClient.phone || "Sin teléfono"}</span><button type="button" onClick={() => { setSelectedClientId(""); setClientSearch(""); setPointId(""); }}>Cambiar</button></div>}{selectedClient && <label>Lugar de entrega *<select value={pointId} onChange={(event) => choosePoint(clientPoints.find((point) => String(point.id) === event.target.value))}><option value="">Selecciona una ubicación…</option>{clientPoints.map((point) => <option key={point.id} value={point.id}>{point.name || point.address || `Ubicación ${point.id}`}</option>)}</select></label>}<div className="commercial-form-grid"><label>Fecha de entrega *<input type="date" value={deliveryDate} onChange={(event) => setDeliveryDate(event.target.value)} /></label><label>Dirección<input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="Se carga con la ubicación" /></label></div><div className="commercial-form-grid commercial-notes-grid"><label>Notas para almacén<textarea value={loadingNotes} onChange={(event) => setLoadingNotes(event.target.value)} placeholder="Preparación, embalaje o producto…" rows={3} /></label><label>Notas para reparto<textarea value={driverNotes} onChange={(event) => setDriverNotes(event.target.value)} placeholder="Horario o indicaciones para la entrega…" rows={3} /></label></div></section><section className="commercial-form-card"><div className="commercial-form-title"><span>1</span><div><h2>Productos</h2><p>Elige artículos habituales arriba o busca otros productos.</p></div></div><div className="commercial-product-add"><label>Producto<input value={productSearch} onChange={(event) => { setProductSearch(event.target.value); setSelectedProduct(null); }} placeholder="Nombre, referencia o código…" autoComplete="off" />{productSearch && !selectedProduct && <div className="commercial-suggestions">{productMatches.length ? productMatches.map((product) => <button type="button" key={product.id} onClick={() => { setSelectedProduct(product); setProductSearch(product.name || ""); }}><b>{product.name}</b><small>{product.sku || "Sin referencia"} · Stock {Number(product.stock || 0)}</small></button>) : <span>No hay productos que coincidan.</span>}</div>}</label><label className="commercial-quantity">Cantidad<input type="number" min="1" value={quantity} onChange={(event) => setQuantity(Math.max(1, Number(event.target.value) || 1))} /></label><label>Formato<select value={quantityUnit} onChange={(event) => setQuantityUnit(event.target.value as Line["quantity_unit"])}><option value="unidad">Unidades</option><option value="caja">Cajas</option><option value="palet">Palés</option></select></label><button type="button" className="commercial-secondary-action" onClick={addLine} disabled={!selectedProduct}>Añadir</button></div><div className="commercial-cart">
<div className="commercial-cart-head"><b>Productos del pedido</b><span>{cart.length} líneas · {euro(total)}</span></div>
{cart.length ? cart.map((line, index) => {
const priceKey = `${line.product_id}-${line.quantity_unit}-${line.units_factor}`;
const showMinimumPrice = Boolean(minimumPriceVisibility[priceKey]);
const editing = editingPriceKey === priceKey;
return <article className="commercial-cart-item" key={priceKey}>
<div className="commercial-cart-row">
<div><b>{line.name}</b><small>{line.quantity_requested} {unitLabel(line.quantity_unit, line.quantity_requested)}{line.units_factor > 1 ? ` · ${line.quantity} unidades` : ""} · {euro(line.unit_price)} / unidad</small></div>
<strong>{euro(line.quantity * line.unit_price)}</strong>
<button type="button" className="commercial-cart-edit" aria-expanded={editing} onClick={() => setEditingPriceKey((current) => current === priceKey ? "" : priceKey)}>{editing ? "Cerrar edición" : "Editar precio"}</button>
<button type="button" aria-label={`Quitar ${line.name}`} onClick={() => setCart((current) => current.filter((_, lineIndex) => lineIndex !== index))}>×</button>
</div>
{editing && <CommercialPriceEditor line={line} showMinimumPrice={showMinimumPrice} onToggleMinimum={() => setMinimumPriceVisibility((current) => ({ ...current, [priceKey]: !current[priceKey] }))} onUpdate={(changes) => setCart((current) => current.map((item, lineIndex) => lineIndex === index ? { ...item, ...changes } : item))} onError={setError} />}
</article>;
}) : <p className="commercial-empty">Añade al menos un producto para continuar.</p>}
</div><div className="commercial-order-total"><span>Total previsto</span><strong>{euro(total)}</strong></div></section><div className="commercial-form-actions"><button type="button" className="commercial-secondary-action" onClick={() => openView("inicio")}>Cancelar</button><button type="submit" className="commercial-primary-action" disabled={saving}>{saving ? "Guardando pedido…" : "Guardar pedido"}</button></div></form></section>}

      {view === "pedidos" && <section className="commercial-list-view"><div className="commercial-list-head"><div><p className="eyebrow">SEGUIMIENTO</p><h1>Mis pedidos</h1><p>Consulta, filtra y gestiona los pedidos de tu cartera.</p></div><button type="button" className="commercial-primary-action" onClick={() => openView("pedido")}>＋ Nuevo pedido</button></div><ListFilterHeader className="commercial-order-filters" ariaLabel="Filtros de pedidos comerciales"><label>Buscar por texto<input value={orderListSearch} onChange={(event) => setOrderListSearch(event.target.value)} placeholder="Código, cliente o notas…" /></label><label>Cliente<select value={orderClientFilter} onChange={(event) => setOrderClientFilter(event.target.value)}><option value="">Todos los clientes</option>{clients.slice().sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "es")).map((client) => <option key={client.id} value={client.id}>{client.name || `Cliente #${client.id}`}</option>)}</select></label><label>Desde<input type="date" value={orderFromDate} onChange={(event) => setOrderFromDate(event.target.value)} /></label><label>Hasta<input type="date" value={orderToDate} onChange={(event) => setOrderToDate(event.target.value)} /></label><label>Estado<select value={orderStatusFilter} onChange={(event) => setOrderStatusFilter(event.target.value)}><option value="">Todos los estados</option>{["Nuevo", "Pendiente", "Confirmado", "Bloqueado", "Pospuesto", "Preparando", "Preparado", "Enviado", "En reparto", "Entregado", "Cancelado", "Facturado"].map((status) => <option key={status}>{status}</option>)}</select></label><label>Facturación<select value={orderBillingFilter} onChange={(event) => setOrderBillingFilter(event.target.value)}><option value="">Todas</option><option>Sin facturar</option><option>Facturado</option></select></label><button type="button" className="commercial-filter-reset" onClick={() => { setOrderListSearch(""); setOrderClientFilter(""); setOrderFromDate(""); setOrderToDate(""); setOrderStatusFilter(""); setOrderBillingFilter(""); }}>Limpiar filtros</button></ListFilterHeader><div className="commercial-filter-summary"><b>{filteredOrders.length}</b> pedidos encontrados <span>· Pulsa cualquier pedido para abrir su ficha completa.</span></div><div className="commercial-list-card">{filteredOrders.map((order) => <OrderRow key={order.id} order={order} clients={clients} detailed onOpen={() => void openOrderDetail(order)} />)}{!filteredOrders.length && <p className="commercial-empty">No hay pedidos que coincidan con los filtros.</p>}</div></section>}

      {view === "clientes" && <section className="commercial-list-view"><ListHead eyebrow="CARTERA COMERCIAL" title="Clientes" description={`${clients.length} clientes disponibles para la ruta.`} search={clientListSearch} onSearch={setClientListSearch} action="Actualizar" onAction={() => void loadData()} /><div className="commercial-client-grid">{filteredClients.map((client) => <article className="commercial-client-card" key={client.id}><span className="commercial-avatar">{String(client.name || "?").slice(0, 1).toUpperCase()}</span><div><h2>{client.name || "Cliente sin nombre"}</h2><p>{client.city || "Ciudad no indicada"}</p><small>{client.phone || "Teléfono no indicado"}</small></div><button type="button" onClick={() => { chooseClient(client); openView("cliente"); }}>Ver cliente <span>›</span></button></article>)}{!filteredClients.length && <p className="commercial-empty">No hay clientes que coincidan.</p>}</div></section>}

      {view === "visitas" && <section className="commercial-list-view"><ListHead eyebrow="RUTA COMERCIAL" title="Visitas" description="Direcciones de tus clientes para preparar la jornada." search={clientListSearch} onSearch={setClientListSearch} action="Actualizar" onAction={() => void loadData()} /><div className="commercial-visits-list">{filteredClients.map((client, index) => <article key={client.id}><span className="commercial-visit-number">{index + 1}</span><div><h2>{client.name || "Cliente sin nombre"}</h2><p>{client.address || "Dirección no indicada"}</p><small>{client.city || "Ciudad no indicada"} · {client.phone || "Sin teléfono"}</small></div><button type="button" onClick={() => { chooseClient(client); openView("pedido"); }}>Pedido <span>›</span></button></article>)}{!filteredClients.length && <p className="commercial-empty">No hay visitas que mostrar.</p>}</div></section>}
      {selectedOrder && <OrderDetailModal order={selectedOrder} lines={selectedOrderLines} clients={clients} points={points} loading={orderDetailLoading} onClose={() => { setSelectedOrder(null); setSelectedOrderLines([]); }} onSave={saveOrderDetail} onStatusChange={changeOrderStatus} onConvert={convertOrderDocument} onPayment={recordOrderPayment} />}
    </section>
  </main>;
}

function CommercialPriceEditor({ line, showMinimumPrice, onToggleMinimum, onUpdate, onError }: { line: Line; showMinimumPrice: boolean; onToggleMinimum: () => void; onUpdate: (changes: Partial<Line>) => void; onError: (message: string) => void }) {
  const minimum = line.real_cost > 0 && line.min_margin_percent > 0 ? line.real_cost / (1 - Math.min(99.99, line.min_margin_percent) / 100) : 0;
  const actualMargin = line.real_cost > 0 && line.unit_price > 0 ? Math.max(-99, (1 - line.real_cost / line.unit_price) * 100) : null;
  const target = line.target_margin || (actualMargin === null ? "" : actualMargin.toFixed(1));
  const belowMinimum = minimum > 0 && line.unit_price + 0.000001 < minimum;
  function applyMargin() {
    const margin = Number(line.target_margin);
    if (!Number.isFinite(margin) || margin < line.min_margin_percent || margin >= 100) {
      onError(`El margen objetivo de ${line.name} debe estar entre ${line.min_margin_percent}% y menos del 100%.`);
      return;
    }
    onUpdate({ unit_price: Number((line.real_cost / (1 - margin / 100)).toFixed(4)) });
    onError("");
  }
  return <div className="commercial-cart-price-editor">
    <label>Precio / unidad<input aria-label={`Precio por unidad de ${line.name}`} type="number" min="0" step="0.01" value={line.unit_price} onChange={(event) => { const value = Number(event.target.value); onUpdate({ unit_price: Number.isFinite(value) ? value : 0, target_margin: "" }); }} /></label>
    <label>Margen objetivo %<input aria-label={`Margen objetivo de ${line.name}`} type="number" min={line.min_margin_percent} max="99.9" step="0.1" value={target} disabled={line.real_cost <= 0} onChange={(event) => onUpdate({ target_margin: event.target.value })} /></label>
    <button type="button" className="commercial-secondary-action" disabled={line.real_cost <= 0 || !line.target_margin} onClick={applyMargin}>Aplicar margen</button>
    <div className="commercial-cart-price-status">
      {minimum > 0 && <><button type="button" className="commercial-minimum-toggle" aria-label={`${showMinimumPrice ? "Ocultar" : "Mostrar"} precio mínimo de ${line.name}`} aria-pressed={showMinimumPrice} title={`${showMinimumPrice ? "Ocultar" : "Mostrar"} precio mínimo`} onClick={onToggleMinimum}><svg viewBox="0 0 24 24" aria-hidden="true">{showMinimumPrice ? <><path d="M3 3 21 21"/><path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"/><path d="M9.9 5.2A10.8 10.8 0 0 1 12 5c6.4 0 10 7 10 7a13.9 13.9 0 0 1-3.1 3.8"/><path d="M6.6 6.6C3.6 8.5 2 12 2 12s3.6 7 10 7a10.5 10.5 0 0 0 4.1-.8"/></> : <><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></>}</svg></button>{showMinimumPrice && <small>Precio mínimo {euro(minimum)} · Margen mínimo {line.min_margin_percent}%</small>}</>}
      <span className={belowMinimum ? "commercial-margin-error" : "commercial-margin-ok"}>{actualMargin === null ? "Sin coste para calcular margen" : `Margen actual: ${actualMargin.toLocaleString("es-ES", { maximumFractionDigits: 1 })}%`}{belowMinimum ? " · Inferior al mínimo" : ""}</span>
    </div>
  </div>;
}

function OrderRow({ order, clients, detailed = false, onOpen }: { order: any; clients: any[]; detailed?: boolean; onOpen?: () => void }) {
  const client = clients.find((item) => Number(item.id) === Number(order.client_id));
  const status = String(order.status || "Pendiente");
  const billing = String(order.billing_status || "").toLowerCase().includes("fact") ? "Facturado" : "Sin facturar";
  const collection = String(order.collection_status || "Sin factura");
  const collectionClass = collection.toLowerCase().replaceAll(" ", "-");
  return <article className={`commercial-order-row${detailed ? " detailed" : ""}${onOpen ? " clickable" : ""}`} role={onOpen ? "button" : undefined} tabIndex={onOpen ? 0 : undefined} onClick={onOpen} onKeyDown={(event) => { if (onOpen && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onOpen(); } }}><span className="commercial-order-icon">▤</span><div><b>{order.code || `Pedido ${order.id}`}</b><h3>{client?.name || "Cliente no indicado"}</h3><small>Entrega {formatDate(order.delivery_date || order.created_at)} · {billing} · <span className={`commercial-collection-badge ${collectionClass}`}>{collection}{collection === "Cobro parcial" ? ` · Pendiente ${euro(Number(order.collection_outstanding_amount || 0))}` : ""}</span></small></div><span className={`commercial-status ${status.toLowerCase().replaceAll(" ", "-")}`}>{status}</span><strong>{euro(Number(order.amount || 0))}</strong><span className="commercial-order-open">Abrir ficha ›</span></article>;
}

function OrderDetailModal({ order, lines, clients, points, loading, onClose, onSave, onStatusChange, onConvert, onPayment }: { order: any; lines: any[]; clients: any[]; points: any[]; loading: boolean; onClose: () => void; onSave: (changes: any) => Promise<void>; onStatusChange: (status: string) => Promise<void>; onConvert: (type: "invoice" | "delivery") => Promise<void>; onPayment: (values: { amount: number; method: string; payment_date: string; reference: string }) => Promise<void> }) {
  const client = clients.find((item) => Number(item.id) === Number(order.client_id));
  const point = points.find((item) => Number(item.id) === Number(order.collection_point_id));
  const billing = String(order.billing_status || "").toLowerCase().includes("fact") ? "Facturado" : "Sin facturar";
  const hasInvoice = Number(order.collection_invoice_id || 0) > 0;
  const collection = String(order.collection_status || "Sin factura");
  const outstanding = Math.max(0, Number(order.collection_outstanding_amount || 0));
  const [editing, setEditing] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [paymentDraft, setPaymentDraft] = useState({ amount: String(outstanding.toFixed(2)), method: "Efectivo", payment_date: today(), reference: "" });
  const [draft, setDraft] = useState({ delivery_date: String(order.delivery_date || "").slice(0, 10), address: order.address || point?.address || client?.address || "", notes: order.notes || "", loading_notes: order.loading_notes || order.notes || "", driver_notes: order.driver_notes || "", status: order.status || "Pendiente" });
  useEffect(() => {
    setDraft({ delivery_date: String(order.delivery_date || "").slice(0, 10), address: order.address || point?.address || client?.address || "", notes: order.notes || "", loading_notes: order.loading_notes || order.notes || "", driver_notes: order.driver_notes || "", status: order.status || "Pendiente" });
    setPaymentDraft((current) => ({ ...current, amount: String(Math.max(0, Number(order.collection_outstanding_amount || 0)).toFixed(2)) }));
  }, [order, point?.address, client?.address]);
  async function run(action: () => Promise<void>) {
    setSaving(true); setActionError("");
    try { await action(); } catch (error: any) { setActionError(error?.message || "No se ha podido completar la acción."); } finally { setSaving(false); }
  }
  async function submitPayment(event: FormEvent) {
    event.preventDefault();
    const amount = Number(paymentDraft.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > outstanding + 0.01) { setActionError(`Indica un importe entre 0,01 € y ${euro(outstanding)}.`); return; }
    await run(async () => { await onPayment({ ...paymentDraft, amount }); setPaymentOpen(false); });
  }
  const statuses = ["Nuevo", "Pendiente", "Confirmado", "Bloqueado", "Pospuesto", "Preparando", "Preparado", "Enviado", "En reparto", "Entregado", "Cancelado", "Facturado"];
  return <div className="commercial-order-detail-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="commercial-order-detail" role="dialog" aria-modal="true" aria-label={`Detalle del pedido ${order.code || order.id}`}>
      <header className="commercial-order-detail-head"><div><p className="eyebrow">FICHA DEL PEDIDO</p><h2>{order.code || `Pedido ${order.id}`}</h2><span>{client?.name || "Cliente no indicado"} · Entrega {formatDate(order.delivery_date || order.created_at)}</span></div><button type="button" className="commercial-detail-close" onClick={onClose} aria-label="Cerrar detalle">×</button></header>
      {loading && <div className="commercial-detail-loading" role="status"><span className="loading-spinner" />Cargando líneas y datos del pedido…</div>}
      <div className="commercial-order-detail-body">
        <div className="commercial-detail-main">
          <section className="commercial-detail-card">
            <div className="commercial-detail-card-head"><h3>Cliente y entrega</h3><button type="button" className="commercial-secondary-action" onClick={() => setEditing((value) => !value)}>{editing ? "Cancelar edición" : "Editar pedido"}</button></div>
            <div className="commercial-detail-data"><div><small>Cliente</small><b>{client?.name || "—"}</b><span>{client?.city || "Ciudad no indicada"} · {client?.phone || "Teléfono no indicado"}</span></div><div><small>Dirección de entrega</small>{editing ? <input value={draft.address} onChange={(event) => setDraft((current) => ({ ...current, address: event.target.value }))} /> : <b>{draft.address || "Dirección no indicada"}</b>}</div><div><small>Fecha de entrega</small>{editing ? <input type="date" value={draft.delivery_date} onChange={(event) => setDraft((current) => ({ ...current, delivery_date: event.target.value }))} /> : <b>{formatDate(order.delivery_date || order.created_at)}</b>}</div><div><small>Lugar de entrega</small><b>{point?.name || point?.address || (order.collection_point_id ? `Ubicación #${order.collection_point_id}` : "No indicado")}</b></div></div>
            {editing ? <div className="commercial-detail-note-grid"><label className="commercial-detail-notes">Nota para almacén<textarea value={draft.loading_notes} onChange={(event) => setDraft((current) => ({ ...current, loading_notes: event.target.value }))} rows={3} /></label><label className="commercial-detail-notes">Nota para reparto<textarea value={draft.driver_notes} onChange={(event) => setDraft((current) => ({ ...current, driver_notes: event.target.value }))} rows={3} /></label><label className="commercial-detail-notes">Notas generales<textarea value={draft.notes} onChange={(event) => setDraft((current) => ({ ...current, notes: event.target.value }))} rows={3} /></label></div> : <div className="commercial-detail-note-grid"><div className="commercial-detail-notes"><small>Nota para almacén</small><p>{order.loading_notes || order.notes || "Sin indicaciones."}</p></div><div className="commercial-detail-notes"><small>Nota para reparto</small><p>{order.driver_notes || "Sin indicaciones."}</p></div></div>}
            {editing && <div className="commercial-detail-actions"><button type="button" className="commercial-primary-action" disabled={saving} onClick={() => void run(async () => { await onSave(draft); setEditing(false); })}>{saving ? "Guardando…" : "Guardar cambios"}</button></div>}
          </section>
          <section className="commercial-detail-card"><div className="commercial-detail-card-head"><div><h3>Líneas del pedido</h3><span>{lines.length} referencias</span></div></div><div className="commercial-detail-lines">{lines.length ? lines.map((line) => <div className="commercial-detail-line" key={line.id}><div><b>{line.product_name}</b><small>{line.quantity_requested || line.quantity} {line.quantity_unit || "unidad"}{Number(line.units_factor || 1) > 1 ? ` · ${line.quantity} unidades` : ""}</small></div><span>{euro(Number(line.unit_price || 0))}</span><strong>{euro(Number(line.amount || Number(line.quantity || 0) * Number(line.unit_price || 0)))}</strong><em>{line.preparation_status || (Number(line.prepared) ? "Preparado" : "Pendiente")}</em></div>) : <p className="commercial-empty">{loading ? "Cargando líneas…" : "Este pedido no tiene líneas registradas."}</p>}</div><div className="commercial-detail-total"><span>Total del pedido</span><strong>{euro(Number(order.amount || lines.reduce((sum, line) => sum + Number(line.amount || Number(line.quantity || 0) * Number(line.unit_price || 0)), 0)))}</strong></div></section>
        </div>
        <aside className="commercial-detail-side">
          <section className="commercial-detail-card commercial-detail-actions-card"><h3>Estado y acciones</h3><label>Estado<select value={String(order.status || "Pendiente")} disabled={saving} onChange={(event) => void run(() => onStatusChange(event.target.value))}>{statuses.map((status) => <option key={status}>{status}</option>)}</select></label><div className="commercial-detail-status"><span className={`commercial-status ${String(order.status || "Pendiente").toLowerCase().replaceAll(" ", "-")}`}>{order.status || "Pendiente"}</span><span className={billing === "Facturado" ? "commercial-billing-done" : "commercial-billing-pending"}>{billing}</span></div>
            <section className="commercial-collection-status"><b>Estado del cobro</b><strong className={collection === "Cobrado" ? "commercial-billing-done" : collection === "Sin factura" ? "commercial-collection-none" : "commercial-billing-pending"}>{collection}</strong>{order.collection_invoice_code && <small>Factura {order.collection_invoice_code}</small>}{collection !== "Sin factura" && <small>{euro(Number(order.collection_paid_amount || 0))} cobrado · {euro(outstanding)} pendiente</small>}</section>
            <button type="button" className="commercial-primary-action" disabled={saving || hasInvoice} onClick={() => void run(() => onConvert("invoice"))}>{saving ? "Procesando…" : hasInvoice ? "Factura ya generada" : "Generar factura"}</button>
            {hasInvoice && outstanding > 0 && !["Cancelado", "Anulada"].includes(String(order.status)) && <button type="button" className="commercial-secondary-action" disabled={saving} onClick={() => { setActionError(""); setPaymentOpen((value) => !value); }}>{paymentOpen ? "Cancelar cobro" : "Registrar cobro"}</button>}
            {paymentOpen && <form className="commercial-payment-form" onSubmit={(event) => void submitPayment(event)}><label>Importe (€)<input type="number" min="0.01" max={outstanding} step="0.01" required value={paymentDraft.amount} onChange={(event) => setPaymentDraft((current) => ({ ...current, amount: event.target.value }))} /></label><label>Medio de pago<select value={paymentDraft.method} onChange={(event) => setPaymentDraft((current) => ({ ...current, method: event.target.value }))}>{["Efectivo", "Tarjeta", "Transferencia", "Bizum", "Otro"].map((method) => <option key={method}>{method}</option>)}</select></label><label>Fecha<input type="date" required value={paymentDraft.payment_date} onChange={(event) => setPaymentDraft((current) => ({ ...current, payment_date: event.target.value }))} /></label><label>Referencia o nota<input value={paymentDraft.reference} onChange={(event) => setPaymentDraft((current) => ({ ...current, reference: event.target.value }))} placeholder="Opcional" /></label><small>Como máximo puedes registrar el pendiente: {euro(outstanding)}.</small><button type="submit" className="commercial-primary-action" disabled={saving}>{saving ? "Registrando…" : "Confirmar cobro"}</button></form>}
            <button type="button" className="commercial-secondary-action" disabled={saving} onClick={() => void run(() => onConvert("delivery"))}>Generar albarán</button><p className="commercial-detail-help">Los cambios quedan registrados con el usuario comercial actual.</p>
          </section>{actionError && <p className="commercial-error" role="alert">{actionError}</p>}
        </aside>
      </div>
    </section>
  </div>;
}

function ListHead({ eyebrow, title, description, search, onSearch, action, onAction }: { eyebrow: string; title: string; description: string; search: string; onSearch: (value: string) => void; action: string; onAction: () => void }) {
  return <div className="commercial-list-head"><div><p className="eyebrow">{eyebrow}</p><h1>{title}</h1><p>{description}</p></div><div className="commercial-list-tools"><input value={search} onChange={(event) => onSearch(event.target.value)} placeholder="Buscar…" aria-label={`Buscar en ${title}`} /><button type="button" className="commercial-secondary-action" onClick={onAction}>{action}</button></div></div>;
}
