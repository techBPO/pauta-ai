# Design System — Pauta

Guia visual e de componentes do **Pauta** para o app desktop (Windows, Tauri + React) e futuras telas web. Serve de referência única para o desenho das telas e para a implementação em Tailwind CSS + componentes **free** do **Arc UI (`uiarc.dev`)**.

---

## 1. Direção visual

**Personalidade:** editorial, calmo e monocromático. O Pauta fica aberto ao lado de chamadas de vídeo por horas — a interface sai da frente do conteúdo, torna a transcrição confortável de ler e deixa o estado de gravação impossível de ignorar.

### Princípios
1. **Calma visual:** superfícies neutras quentes, hierarquia por tipografia e borda fina de `1px`, sem sombras pesadas nem decoração gratuita.
2. **Ação em tinta, cor só para semântica:** o CTA principal e o foco usam **Carvão / Tinta** (`#1C1B18` no claro / `#F4F2EC` no escuro). Cor entra exclusivamente para significado: vermelho para gravação ativa e erro crítico, âmbar para pausa e lacuna de captura (INV-03), verde contido apenas para verificação concluída/sucesso.
3. **Leitura primeiro:** largura de coluna de transcrição limitada (~68 caracteres) com entrelinha generosa e timestamps alinhados em fonte monoespaçada tabular.
4. **Claro e escuro nativos:** ambos os temas existem desde o marco 002, seguindo automaticamente o tema do Windows (com opção manual nos ajustes).
5. **Movimento contido:** micro-interações sutis (150–200 ms, respeitando `prefers-reduced-motion`). O único elemento pulsante da interface é o indicador de gravação ativa.

### O que evitar
- Gradientes decorativos, brilho neon ou glassmorphism.
- Paletas roxo/azul genéricas de "app de IA".
- Excesso de badges coloridos na mesma tela.
- Textos longos em largura total de janela widescreen.

---

## 2. Identidade e logo

**Símbolo adotado:** **Pauta + ponto** — 3 linhas horizontais de pauta/agenda combinadas a 1 ponto de gravação no canto superior direito. Geométrico, monocromático em repouso e legível em `16×16` (bandeja do Windows).

- **Em repouso:** todas as formas em `currentColor`.
- **Gravando (header, pill flutuante e tray):** o ponto superior direito acende em `--danger` (`#C93B2B` no claro / `#E56353` no escuro).
- **Ícone do app (`.ico` Windows):** squircle `#1C1B18` com linhas `#FAF9F6` e ponto `#E56353`.

```svg
<!-- Ícone 24x24 (base para 16px, 32px e header) -->
<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
  <rect x="3" y="5.5" width="12" height="2.2" rx="1.1" fill="currentColor" />
  <circle cx="19" cy="6.6" r="2.2" fill="#C93B2B" />
  <rect x="3" y="10.9" width="18" height="2.2" rx="1.1" fill="currentColor" />
  <rect x="3" y="16.3" width="14" height="2.2" rx="1.1" fill="currentColor" />
</svg>
```

### Wordmark
`pauta` em **Geist SemiBold (600)**, tracking `-0.03em`, acompanhado do símbolo à esquerda com espaçamento de `8px`.

---

## 3. Paleta de cores (Light e Dark)

Contraste mínimo **WCAG AA** (`≥ 4.5:1` para texto normal, `≥ 3:1` para ícones e elementos de UI).

### Neutros quentes e ação principal (Carvão / Tinta)
| Token | Light | Dark | Uso |
|---|---|---|---|
| `--bg-canvas` | `#FAF9F6` | `#141413` | Fundo principal da área de conteúdo |
| `--bg-surface` | `#FFFFFF` | `#1C1B19` | Cards, sidebar, pill flutuante, painéis |
| `--bg-subtle` | `#F3F1EC` | `#252420` | Hover de lista, tag `Remoto`, inputs |
| `--border-subtle` | `#E6E2DA` | `#2E2C27` | Divisores, bordas de sidebar, cards e painéis |
| `--border-strong` | `#D2CCC0` | `#3F3C35` | Bordas de inputs, tag `Você`, foco secundário |
| `--text-primary` | `#1C1B18` | `#F4F2EC` | Títulos, transcrição final, labels ativos |
| `--text-secondary` | `#5C5850` | `#B5AFA4` | Metadados, subtítulos, origem `Remoto` |
| `--text-muted` | `#8A8478` | `#7E786E` | Timestamps, placeholders, texto parcial |
| `--action-primary` | `#1C1B18` | `#F4F2EC` | CTA principal (Nova reunião, Avançar, Encerrar) |
| `--action-primary-hover` | `#33312C` | `#DFDCD3` | Hover do CTA principal |
| `--action-primary-fg` | `#FAF9F6` | `#141413` | Texto sobre `--action-primary` |

### Semânticas (estritas)
| Estado | Token | Light | Dark | Uso |
|---|---|---|---|---|
| Gravando / Erro | `--danger` | `#C93B2B` | `#E56353` | Ponto de gravação ativa, botão destrutivo, status `Falha` |
| Gravando / Erro (fundo) | `--danger-tint` | `#FDF0EE` | `#2E1917` | Pill "Gravando", banner de erro |
| Lacuna (INV-03) / Pausa | `--warning` | `#B4690E` | `#E09A3E` | Banner/marcador de lacuna, alerta na pill, status `Pausada` |
| Lacuna / Pausa (fundo) | `--warning-tint` | `#FDF6EA` | `#2B2113` | Fundo de alerta de lacuna e estado pausado |
| Sucesso / Verificado | `--success` | `#1F5E43` | `#4FA882` | SHA-256 verificado, modelo pronto, feedback "Copiado" |
| Sucesso (fundo) | `--success-tint` | `#EAF3EE` | `#182B22` | Badge discreto "Modelo pronto / Offline" |

### Separação de interlocutores na transcrição (feed editorial linear)
- **`Você` (microfone):** tag discreta em tinta suave (`background: #ECEAE3` / dark `#2C2A25`, `border: 1px solid var(--border-strong)`, texto `--text-primary`).
- **`Remoto` (sistema):** tag mais leve (`background: var(--bg-subtle)`, texto `--text-secondary`, sem borda forte).
- **Texto parcial (em andamento):** `--text-muted` em itálico leve até virar segmento final em `--text-primary`.

---

## 4. Tipografia

- **Sans (UI e leitura):** `Geist`, fallback `Inter`, `Segoe UI`, `system-ui`, `sans-serif`.
- **Mono (técnico):** `Geist Mono`, fallback `Cascadia Mono`, `ui-monospace`, `monospace` — sempre com `font-variant-numeric: tabular-nums`.

| Estilo | Fonte | Tamanho / Linha | Peso | Tracking | Uso |
|---|---|---|---|---|---|
| `title` | Sans | `20px / 28px` | `600` | `-0.02em` | Título da tela / título da reunião |
| `section` | Sans | `15px / 22px` | `600` | `-0.01em` | Cabeçalhos de bloco e etapas do wizard |
| `body` | Sans | `14px / 22px` | `400` | `0` | Texto de interface e descrições |
| `transcript` | Sans | `15px / 25px` | `400` | `0` | Parágrafos da transcrição (leitura longa) |
| `label` | Sans | `12px / 16px` | `500` | `0.01em` | Badges, tags `Você`/`Remoto`, botões pequenos |
| `mono` | Mono | `12px / 18px` | `400` | `0` | Timestamps (`04:12`), cronômetro, MB/%, SHA-256 |

---

## 5. Layout, espaçamento, raios e elevação

- **Shell principal (desktop):**
  - **Sidebar fixa à esquerda:** `260px` (`min-width: 240px`), fundo `--bg-surface`, borda direita `1px solid var(--border-subtle)`. Contém logo no topo, botão `Nova reunião`, lista cronológica de reuniões e acesso a `Ajustes` no rodapé.
  - **Área principal à direita:** fundo `--bg-canvas`, barra superior fixa (`56px`) e coluna de leitura centralizada (`max-width: 680px`) com padding horizontal mínimo de `24px`.
- **Pill flutuante (`always-on-top` durante a gravação):**
  - Janela compacta (~`260×40px`), arrastável, raio `999px` (pill), fundo `--bg-surface`, borda `1px solid var(--border-strong)` e sombra curta.
  - Mostra: ponto vermelho pulsante (ou âmbar em pausa/lacuna) + cronômetro `mono` + botões `Pausar/Retomar`, `Encerrar` e `Abrir janela`.
- **Base de espaçamento:** múltiplos de `4px` (`4, 8, 12, 16, 20, 24, 32, 48`).
- **Raios:**
  - `6px` (`--radius-sm`): botões, inputs, tags, badges.
  - `10px` (`--radius-md`): cards, banners/marcadores de lacuna, itens da sidebar.
  - `14px` (`--radius-lg`): modais, diálogos de confirmação, card do wizard de onboarding.
- **Elevação:**
  - Padrão: `1px solid var(--border-subtle)` sem sombra.
  - Popovers, modais e pill flutuante: `1px solid var(--border-strong)` + sombra curta `0 8px 24px rgba(28, 27, 24, 0.10)` (light) ou `0 8px 24px rgba(0, 0, 0, 0.42)` (dark).

---

## 6. Tokens CSS (Tailwind v4 / CSS Variables)

```css
:root {
  --bg-canvas: #faf9f6;
  --bg-surface: #ffffff;
  --bg-subtle: #f3f1ec;
  --border-subtle: #e6e2da;
  --border-strong: #d2ccc0;

  --text-primary: #1c1b18;
  --text-secondary: #5c5850;
  --text-muted: #8a8478;

  --action-primary: #1c1b18;
  --action-primary-hover: #33312c;
  --action-primary-fg: #faf9f6;

  --speaker-you-bg: #eceae3;
  --speaker-you-border: #d2ccc0;
  --speaker-remote-bg: #f3f1ec;

  --danger: #c93b2b;
  --danger-tint: #fdf0ee;
  --warning: #b4690e;
  --warning-tint: #fdf6ea;
  --success: #1f5e43;
  --success-tint: #eaf3ee;

  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
}

.dark {
  --bg-canvas: #141413;
  --bg-surface: #1c1b19;
  --bg-subtle: #252420;
  --border-subtle: #2e2c27;
  --border-strong: #3f3c35;

  --text-primary: #f4f2ec;
  --text-secondary: #b5afa4;
  --text-muted: #7e786e;

  --action-primary: #f4f2ec;
  --action-primary-hover: #dfdcd3;
  --action-primary-fg: #141413;

  --speaker-you-bg: #2c2a25;
  --speaker-you-border: #3f3c35;
  --speaker-remote-bg: #252420;

  --danger: #e56353;
  --danger-tint: #2e1917;
  --warning: #e09a3e;
  --warning-tint: #2b2113;
  --success: #4fa882;
  --success-tint: #182b22;
}
```

---

## 7. Mapeamento de componentes (Arc UI free + shadcn/ui)

Todos os componentes vêm do catálogo **free** do **Arc UI (`uiarc.dev`, registry `@uiarc`)** ou da base aberta `shadcn/ui`, estilizados com os tokens acima (zero Arc Pro).

| Elemento na Spec 002 | Componente base | Observações |
|---|---|---|
| Botões (Nova reunião, Pausar, Encerrar, Copiar) | Button (`@uiarc` / shadcn) | Variantes: `primary` (`--action-primary`), `secondary` (`--bg-subtle`), `ghost`, `danger` (`--danger`) |
| Wizard de onboarding (3 passos) | Card + Step indicator | 1 etapa por tela com `Voltar` / `Avançar` |
| Seletor de microfone | Select / Combobox | Lista dispositivos reais do Windows + medidor simples de nível ao lado |
| Consentimento | Checkbox | Botão `Avançar` só habilita quando marcado |
| Download do modelo `small` | Progress + Status Badge | Porcentagem, MB e SHA-256 em `mono` tabular |
| Indicador de gravação (header + pill flutuante) | Status Pill custom | Ponto pulsante `--danger` + cronômetro `mono` + sinalização `--warning` se houver lacuna |
| Alerta de lacuna (INV-03) | Alert / Callout (`--warning-tint`) | Banner no topo + marcador inline na linha do tempo da transcrição |
| Confirmação de exclusão | AlertDialog | Ação destrutiva em `--danger`, informando remoção definitiva do SQLite |
| Feedback "Transcrição copiada" | Toast discreto | 2 s, canto inferior direito |

---

## 8. Checklist das 5 peças para o canvas de design

1. **Onboarding (Wizard 3 passos):** card centralizado (`max-w: 480px`) com indicador de etapa (`1/3`, `2/3`, `3/3`):
   - *Passo 1:* Consentimento de loopback global + checkbox obrigatório.
   - *Passo 2:* Seleção de microfone + barra de nível em tempo real.
   - *Passo 3:* Download do modelo `small` (estados: não baixado, baixando, verificando SHA-256, erro, pronto).
2. **Shell + Lista de reuniões (Sidebar fixa):** logo + `Nova reunião` + lista ordenada (título, data, duração, status, badge discreto de lacuna) + estado vazio na área principal + `Ajustes` no rodapé.
3. **Captura ativa (área principal):** barra superior com pill `Gravando`/`Pausada` + cronômetro `mono` + controles `Pausar`/`Retomar` e `Encerrar` + seletor de microfone; banner de lacuna (INV-03) no topo; coluna central (`680px`) com feed linear (`timestamp` + tag `Você`/`Remoto` + texto) e marcador inline de lacuna; estados `Pré-gravação`, `Finalizando` e `Falha`.
4. **Pill flutuante (`always-on-top`):** barra compacta para quando o usuário está no Meet/Zoom/Teams — estados: `Gravando`, `Pausada` e `Lacuna detectada`.
5. **Detalhe da reunião (área principal):** cabeçalho com título editável inline, metadados, resumo de lacunas (quando houver), botões `Copiar` e `Excluir`; coluna central (`680px`) com transcrição completa e marcadores inline de lacuna.
