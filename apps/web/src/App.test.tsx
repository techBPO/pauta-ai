// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App.tsx";

const workspaces = [
  { id: "workspace-a", name: "Equipe A" },
  { id: "workspace-b", name: "Equipe B" },
];

function page(titles: string[], nextCursor: string | null = null) {
  return Response.json({
    items: titles.map((title, index) => ({
      id: title,
      title,
      workspaceId: "workspace-a",
      startedAt: `2026-12-08T1${index % 9}:00:00.000Z`,
      status: "ready",
      visibility: "workspace",
    })),
    nextCursor,
  });
}

function mockApi(meetings: (url: URL, init: RequestInit) => Promise<Response> | Response) {
  const fetch = vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/v1/auth/login") {
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        email: "leitora@example.test",
        password: "senha-sintetica",
      });
      return Response.json({
        user: { name: "Marina" },
        accessToken: "token-sintetico",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer token-sintetico");
    if (url.pathname === "/v1/workspaces") return Response.json({ items: workspaces });
    if (url.pathname === "/v1/meetings") return meetings(url, init);
    if (url.pathname === "/v1/auth/logout") return new Response(null, { status: 204 });
    throw new Error("Rota de teste não configurada");
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function enter() {
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByLabelText("E-mail"), "leitora@example.test");
  await user.type(screen.getByLabelText("Senha"), "senha-sintetica");
  await user.click(screen.getByRole("button", { name: "Entrar" }));
  return user;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("entra, pagina as reuniões do workspace selecionado e limpa a sessão ao sair", async () => {
  const fetch = mockApi((url) => {
    expect(url.searchParams.get("workspaceId")).toBe("workspace-a");
    return url.searchParams.get("cursor") === "pagina-2"
      ? page(["Planejamento de dezembro"])
      : page(["Revisão do piloto"], "pagina-2");
  });
  const user = await enter();
  expect(await screen.findByText("Revisão do piloto")).toBeVisible();
  expect(screen.getByLabelText("Workspace")).toHaveValue("workspace-a");
  await user.click(screen.getByRole("button", { name: "Carregar mais" }));
  expect(await screen.findByText("Planejamento de dezembro")).toBeVisible();
  expect(screen.getByText("Revisão do piloto")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Carregar mais" })).not.toBeInTheDocument();
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);

  await user.click(screen.getByRole("button", { name: "Sair" }));
  expect(screen.getByRole("button", { name: "Entrar" })).toBeVisible();
  expect(screen.queryByText("Revisão do piloto")).not.toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith(
    "/v1/auth/logout",
    expect.objectContaining({ method: "POST" }),
  );
});

it("retorna ao login quando a API recusa a sessão em uma nova página", async () => {
  mockApi((url) =>
    url.searchParams.has("cursor")
      ? new Response(null, { status: 401 })
      : page(["Revisão do piloto"], "pagina-2"),
  );
  const user = await enter();
  await user.click(await screen.findByRole("button", { name: "Carregar mais" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Sessão expirada");
  expect(screen.queryByText("Revisão do piloto")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Entrar" })).toBeVisible();
});

it("descarta respostas anteriores mesmo ao voltar para o mesmo workspace", async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), async (arriveFromAFirst) => {
      const pending: Array<(response: Response) => void> = [];
      const requestedWorkspaces: Array<string | null> = [];
      mockApi(
        (url) =>
          new Promise((resolve) => {
            requestedWorkspaces.push(url.searchParams.get("workspaceId"));
            pending.push(resolve);
          }),
      );
      try {
        const user = await enter();
        const selector = await screen.findByLabelText("Workspace");
        await user.selectOptions(selector, "workspace-b");
        await user.selectOptions(selector, "workspace-a");
        expect(requestedWorkspaces).toEqual(["workspace-a", "workspace-b", "workspace-a"]);
        const order = arriveFromAFirst ? [0, 1] : [1, 0];
        await act(async () => {
          for (const index of order) pending[index]?.(page(["Resultado fora do escopo atual"]));
        });
        expect(screen.queryByText("Resultado fora do escopo atual")).not.toBeInTheDocument();
        await act(async () => pending[2]?.(page(["Reunião do workspace atual"])));
        expect(await screen.findByText("Reunião do workspace atual")).toBeVisible();
      } finally {
        cleanup();
      }
    }),
    { examples: [[false], [true]], numRuns: 2 },
  );
});
