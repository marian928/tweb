import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApi } from "./api.js";

const ACTIVE = new Set(["queued", "running"]);
const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

function Login({ api, onLogin }) {
  const [email, setEmail] = useState("ana@example.test");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { data } = await api.login(email, password);
      onLogin(data);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card narrow" onSubmit={submit}>
      <h1>Sign in</h1>
      <label htmlFor="email">Email</label>
      <input id="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
      <label htmlFor="password">Password</label>
      <input id="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required />
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
    </form>
  );
}

function Upload({ api, onUploaded }) {
  const [file, setFile] = useState(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    if (!file) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await api.uploadImport(file);
      setMessage(result.meta.duplicate ? "This file was already imported; showing the existing import." : "Upload accepted. Processing runs in the background.");
      onUploaded();
    } catch (failure) {
      setMessage(failure.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card" onSubmit={submit}>
      <h2>Import a CSV file</h2>
      <p className="hint">Columns: date, region, category, product, quantity, unit_price</p>
      <input type="file" accept=".csv,text/csv" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
      <button type="submit" disabled={!file || busy}>{busy ? "Uploading…" : "Upload"}</button>
      {message && <p role="status">{message}</p>}
    </form>
  );
}

function ImportList({ imports, loading, error }) {
  return (
    <section className="card">
      <h2>Import history</h2>
      {error && <p role="alert" className="error">{error}</p>}
      {loading && imports.length === 0 && <p role="status">Loading imports…</p>}
      {!loading && imports.length === 0 && !error && <p>No imports yet.</p>}
      <ul className="imports">
        {imports.map((item) => (
          <li key={item.id}>
            <div className="row">
              <strong>{item.fileName}</strong>
              <span className={`badge ${item.job.status}`}>{item.job.status}</span>
            </div>
            <progress max="1" value={item.job.progress} aria-label={`Progress of ${item.fileName}`} />
            <small>
              {item.job.validRows} valid, {item.job.invalidRows} rejected
              {item.job.errorMessage ? ` — ${item.job.errorMessage}` : ""}
            </small>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Summary({ api, refreshKey }) {
  const [groupBy, setGroupBy] = useState("month");
  const [state, setState] = useState({ loading: true, error: "", rows: [] });

  useEffect(() => {
    let cancelled = false;
    setState((current) => ({ ...current, loading: true, error: "" }));
    api.summary({ groupBy, pageSize: "50", sort: "key" })
      .then((result) => { if (!cancelled) setState({ loading: false, error: "", rows: result.data }); })
      .catch((failure) => { if (!cancelled) setState({ loading: false, error: failure.message, rows: [] }); });
    return () => { cancelled = true; };
  }, [api, groupBy, refreshKey]);

  return (
    <section className="card">
      <div className="row">
        <h2>Revenue summary</h2>
        <select value={groupBy} onChange={(event) => setGroupBy(event.target.value)} aria-label="Group by">
          <option value="month">by month</option>
          <option value="region">by region</option>
          <option value="category">by category</option>
        </select>
      </div>
      {state.loading && <p role="status">Loading summary…</p>}
      {state.error && <p role="alert" className="error">{state.error}</p>}
      {!state.loading && !state.error && state.rows.length === 0 && <p>No completed imports yet.</p>}
      {state.rows.length > 0 && (
        <table>
          <thead><tr><th>{groupBy}</th><th>Rows</th><th>Quantity</th><th>Revenue</th></tr></thead>
          <tbody>
            {state.rows.map((row) => (
              <tr key={row.key}><td>{row.key}</td><td>{row.rows}</td><td>{row.quantity}</td><td>{euro.format(row.revenueCents / 100)}</td></tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export default function App() {
  const [session, setSession] = useState(null);
  const tokenRef = useRef(null);
  tokenRef.current = session?.token ?? null;
  const api = useMemo(() => createApi(() => tokenRef.current), []);
  const [imports, setImports] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);

  const loadImports = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.listImports({ pageSize: "20", sort: "-createdAt" });
      setImports(result.data);
      setError("");
    } catch (failure) {
      if (failure.status === 401) setSession(null);
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (session) loadImports();
  }, [session, loadImports]);

  const hasActive = imports.some((item) => ACTIVE.has(item.job.status));
  useEffect(() => {
    if (!session || !hasActive) return undefined;
    const timer = setInterval(async () => {
      await loadImports();
      setRefreshKey((key) => key + 1);
    }, 1500);
    return () => clearInterval(timer);
  }, [session, hasActive, loadImports]);

  if (!session) return <main><Login api={api} onLogin={setSession} /></main>;

  return (
    <main>
      <header className="row">
        <h1>Reporting Platform</h1>
        <span>{session.user.displayName} ({session.user.role})</span>
        <button type="button" onClick={async () => { await api.logout().catch(() => {}); setSession(null); }}>Sign out</button>
      </header>
      <Upload api={api} onUploaded={loadImports} />
      <ImportList imports={imports} loading={loading} error={error} />
      <Summary api={api} refreshKey={refreshKey} />
    </main>
  );
}
