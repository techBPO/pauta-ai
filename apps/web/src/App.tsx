import { AudioLines, LogOut } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { ApiError, listWorkspaces, type Session, signIn, signOut, type Workspace } from "./api.ts";
import { MeetingList } from "./MeetingList.tsx";

function Brand() {
  return (
    <div className="brand">
      <span className="brand-icon">
        <AudioLines size={20} aria-hidden="true" />
      </span>
      Pauta
    </div>
  );
}

function Login({
  notice,
  onLogin,
}: {
  notice: string | null;
  onLogin: (session: Session) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setProblem(null);
    try {
      onLogin(await signIn(String(form.get("email")).trim(), String(form.get("password"))));
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.status === 401
          ? "E-mail ou senha inválidos."
          : "Não foi possível entrar. Tente novamente.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login-page">
      <section className="login-card" aria-labelledby="login-heading">
        <Brand />
        <h1 id="login-heading">Entrar no Pauta</h1>
        <p>Consulte as reuniões dos seus workspaces.</p>
        <form onSubmit={submit}>
          <label>
            E-mail
            <input type="email" name="email" autoComplete="username" required />
          </label>
          <label>
            Senha
            <input type="password" name="password" autoComplete="current-password" required />
          </label>
          {(problem ?? notice) && (
            <p className="message" role="alert">
              {problem ?? notice}
            </p>
          )}
          <button className="button button-primary" type="submit" disabled={busy}>
            {busy ? "Entrando…" : "Entrar"}
          </button>
        </form>
      </section>
    </main>
  );
}

function Dashboard({
  session,
  onExpired,
  onSignOut,
}: {
  session: Session;
  onExpired: () => void;
  onSignOut: () => void;
}) {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [workspaceId, setWorkspaceId] = useState("");
  const [workspaceError, setWorkspaceError] = useState(false);
  const workspace = workspaces?.find((item) => item.id === workspaceId);

  useEffect(() => {
    if (workspaces !== null || workspaceError) return;
    const controller = new AbortController();
    const { signal } = controller;
    void listWorkspaces(session.accessToken, signal).then(
      (items) => {
        if (signal.aborted) return;
        setWorkspaces(items);
        setWorkspaceId(items[0]?.id ?? "");
      },
      (err: unknown) => {
        if (signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) onExpired();
        else setWorkspaceError(true);
      },
    );
    return () => controller.abort();
  }, [session.accessToken, onExpired, workspaces, workspaceError]);

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <Brand />
          <div className="account">
            <span>{session.user.name}</span>
            <button className="button button-quiet" type="button" onClick={onSignOut}>
              <LogOut size={16} aria-hidden="true" /> Sair
            </button>
          </div>
        </div>
      </header>
      <main className="dashboard">
        <div className="dashboard-heading">
          <div>
            {workspace && <p className="workspace-name">{workspace.name}</p>}
            <h1>Reuniões</h1>
          </div>
          {workspaces && workspaces.length > 0 && (
            <label className="workspace-picker">
              Workspace
              <select value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)}>
                {workspaces.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {workspaceError ? (
          <div className="panel panel-message">
            <p role="alert">Não foi possível carregar os workspaces.</p>
            <button className="button" type="button" onClick={() => setWorkspaceError(false)}>
              Tentar novamente
            </button>
          </div>
        ) : workspaces === null ? (
          <p className="panel panel-message" role="status">
            Carregando workspaces…
          </p>
        ) : workspaces.length === 0 ? (
          <p className="panel panel-message">Sua conta ainda não participa de um workspace.</p>
        ) : workspace ? (
          <MeetingList
            key={workspace.id}
            token={session.accessToken}
            workspaceId={workspace.id}
            onExpired={onExpired}
          />
        ) : null}
      </main>
    </>
  );
}

export function App() {
  const [auth, setAuth] = useState<{ session: Session | null; notice?: string }>({ session: null });
  const { session } = auth;
  const expire = useCallback(() => {
    setAuth({ session: null, notice: "Sessão expirada. Entre novamente." });
  }, []);

  useEffect(() => {
    if (!session) return;
    const timer = window.setTimeout(
      expire,
      Math.max(0, Date.parse(session.expiresAt) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [session, expire]);

  if (!session)
    return <Login notice={auth.notice ?? null} onLogin={(session) => setAuth({ session })} />;

  return (
    <Dashboard
      session={session}
      onExpired={expire}
      onSignOut={() => {
        const signedOut = { session: null };
        setAuth(signedOut);
        void signOut(session.accessToken).catch((err: unknown) => {
          if (err instanceof ApiError && err.status === 401) return;
          setAuth((current) =>
            current === signedOut
              ? {
                  session: null,
                  notice: "Você saiu do painel. A API não confirmou o encerramento da sessão.",
                }
              : current,
          );
        });
      }}
    />
  );
}
