"use client";

import { useEffect, useState, type FormEvent } from "react";
import { APP_VERSION } from "../version";

type PwaView = "almacen" | "reparto" | "comercial";
type PwaUser = { username: string; role?: string; name?: string; permissions?: string };
type InstallPromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };

const VIEW_INFO: Record<PwaView, { label: string; description: string; icon: string; path: string }> = {
  almacen: { label: "Almacén", description: "Preparación y carga de pedidos", icon: "▦", path: "/almacen" },
  reparto: { label: "Reparto", description: "Ruta, entregas, cobros e incidencias", icon: "↗", path: "/reparto" },
  comercial: { label: "Comercial", description: "Pedidos, clientes y gestión comercial", icon: "€", path: "/comercial" },
};

function readStoredSession(): PwaUser | null {
  try {
    const raw = localStorage.getItem("excluvas.session") || sessionStorage.getItem("excluvas.session");
    return raw ? JSON.parse(raw) as PwaUser : null;
  } catch { return null; }
}

function allowedViews(user: PwaUser): PwaView[] {
  if (user.role === "admin") return ["almacen", "reparto", "comercial"];
  if (user.role === "repartidor") return ["reparto"];
  let permissions: string[] = [];
  try { permissions = user.permissions === "*" ? [] : JSON.parse(user.permissions || "[]"); } catch {}
  if (user.permissions === "*") return ["almacen", "reparto", "comercial"];
  const views: PwaView[] = [];
  if (permissions.includes("Preparación de pedidos") || permissions.includes("Stock")) views.push("almacen");
  if (permissions.includes("Reparto")) views.push("reparto");
  if (["Pedidos", "Clientes", "Contactos", "Presupuestos", "Facturas"].some((module) => permissions.includes(module))) views.push("comercial");
  return views;
}

function PwaTruckIcon() {
  return <svg viewBox="0 0 32 32" aria-hidden="true" focusable="false"><path d="M3 8h16v13H3zM19 13h5l5 5v3H19zM24 13v5h5M3 18h16" /><circle cx="8" cy="24" r="3" /><circle cx="25" cy="24" r="3" /></svg>;
}

export default function PwaEntryPage() {
  const [users, setUsers] = useState<PwaUser[]>([]);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [activeSession, setActiveSession] = useState<PwaUser | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [error, setError] = useState("");
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setActiveSession(readStoredSession());
    setReady(true);
    const beforeInstall = (event: Event) => { event.preventDefault(); setInstallPrompt(event as InstallPromptEvent); };
    const onInstalled = () => { setInstalled(true); setInstallPrompt(null); };
    window.addEventListener("beforeinstallprompt", beforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    if (window.matchMedia("(display-mode: standalone)").matches) setInstalled(true);
    const controller = new AbortController();
    fetch("/api/users", { signal: controller.signal })
      .then((response) => response.ok ? response.json() : [])
      .then((data) => {
        const active = Array.isArray(data) ? data.filter((item: PwaUser & { deleted?: number }) => Number(item.deleted || 0) === 0) : [];
        setUsers(active);
        if (active.length) setName(active[0].username);
      }).catch(() => undefined);
    return () => {
      controller.abort();
      window.removeEventListener("beforeinstallprompt", beforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  function persistSession(user: PwaUser) {
    const session = JSON.stringify(user);
    if (remember) { localStorage.setItem("excluvas.session", session); sessionStorage.removeItem("excluvas.session"); }
    else { sessionStorage.setItem("excluvas.session", session); localStorage.removeItem("excluvas.session"); }
    setActiveSession(user);
    setPassword("");
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!name || !password) { setError("Selecciona tu usuario y escribe la contraseña para continuar."); return; }
    setLoginBusy(true);
    try {
      const response = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, password }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.user) { setError(data.error || "Usuario o contraseña incorrectos."); return; }
      persistSession(data.user);
    } catch { setError("No se puede conectar con el CRM. Comprueba la conexión."); }
    finally { setLoginBusy(false); }
  }

  async function installApp() {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  }

  const views = activeSession ? allowedViews(activeSession) : [];
  const customerSessionExists = typeof window !== "undefined" && Boolean(localStorage.getItem("excluvas.portal.session"));

  useEffect(() => {
    if (!ready || !activeSession || views.length !== 1 || customerSessionExists) return;
    window.location.replace(VIEW_INFO[views[0]].path);
  }, [activeSession, customerSessionExists, ready, views]);

  return (
    <main className="pwa-entry-page">
      <section className="pwa-entry-shell" aria-labelledby="pwa-title">
        <header className="pwa-entry-header">
          <a className="pwa-entry-brand" href="/crm" aria-label="Volver al CRM"><span className="pwa-entry-mark" aria-hidden="true">E</span><div><strong>Exclusivas</strong><span>Inteligentes</span></div></a>
          <span className="pwa-entry-version">v{APP_VERSION}</span>
        </header>

        <div className="pwa-entry-card">
          <div className="pwa-entry-intro">
            <span className="pwa-entry-kicker">Aplicación Exclusivas Inteligentes</span>
            <h1 id="pwa-title">{activeSession ? `Hola, ${activeSession.name || activeSession.username}` : "Accede a tu espacio"}</h1>
            <p>{activeSession ? "Elige una de las áreas disponibles para tu usuario." : "Una sola aplicación para el equipo y los clientes."}</p>
          </div>

          {!ready ? <p role="status">Comprobando sesión…</p> : activeSession ? (
            <>
              {views.length ? <div className="pwa-view-grid" aria-label="Áreas disponibles">
                {views.map((view) => <a key={view} className="pwa-view-card" href={VIEW_INFO[view].path}>
                  <span className={`pwa-view-icon${view === "reparto" ? " pwa-view-icon-truck" : ""}`} aria-hidden="true">{view === "reparto" ? <PwaTruckIcon /> : VIEW_INFO[view].icon}</span>
                  <span><strong>{VIEW_INFO[view].label}</strong><small>{VIEW_INFO[view].description}</small></span><span className="pwa-view-arrow" aria-hidden="true">→</span>
                </a>)}
              </div> : <p className="pwa-entry-error" role="alert">Este usuario no tiene permisos para las áreas móviles. Contacta con el administrador.</p>}
              <div className="pwa-entry-session-actions">
                {customerSessionExists && <a className="pwa-customer-session-link" href="/cliente">Continuar al área de cliente guardada →</a>}
                <button type="button" className="pwa-secondary-button" onClick={() => { localStorage.removeItem("excluvas.session"); sessionStorage.removeItem("excluvas.session"); setActiveSession(null); setError(""); }}>Cambiar de usuario</button>
              </div>
            </>
          ) : (
            <div className="pwa-entry-options">
              <form className="pwa-login-form" onSubmit={login}>
                <strong className="pwa-entry-option-title">Acceso del equipo</strong>
                <label>Usuario<select required value={name} onChange={(event) => setName(event.target.value)}><option value="" disabled>Selecciona tu usuario</option>{users.map((item) => <option key={item.username} value={item.username}>{item.username}</option>)}</select></label>
                <label>Contraseña<input type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} /></label>
                <label className="pwa-remember-option"><input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />Recordarme en este equipo</label>
                {error && <small className="pwa-entry-error" role="alert">{error}</small>}
                <button className="pwa-entry-button" disabled={loginBusy}>{loginBusy ? "Comprobando…" : "Entrar"}</button>
              </form>
              <div className="pwa-customer-entry"><span className="pwa-entry-option-title">¿Eres cliente?</span><p>Consulta pedidos, entregas y facturas desde tu área.</p><a className="pwa-secondary-button" href="/cliente">Entrar en mi área de cliente →</a></div>
            </div>
          )}
        </div>

        <footer className="pwa-entry-footer">
          {installPrompt && !installed ? <button type="button" className="pwa-install-button" onClick={installApp}>＋ Instalar aplicación</button> : <span>{installed ? "Aplicación instalada" : "Una instalación para el equipo y los clientes"}</span>}
          <span>v{APP_VERSION}</span>
        </footer>
      </section>
    </main>
  );
}
