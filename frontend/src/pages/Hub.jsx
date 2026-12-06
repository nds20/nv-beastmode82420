// The Beastmode 82420 brand hub — route "/".
//
// Structure (owner-directed, built to be re-skinned/re-arted without
// restructuring):
//   1. Hero artwork — a single <img> (/images/beastmode-logo-emblem.svg),
//      the owner's Beast-form portrait emblem supplied on 2026-11-07
//      (replacing the Beast Gohan emblem he supplied on 2026-11-01,
//      which replaced the original stadium banner; the old asset stays
//      at /images/logo-hero.svg for revert). It sits centered at a
//      constrained width (.hub-hero); its black surround blends into
//      the page. The buttons below are real HTML links.
//   2. The keystone feature block — Friends With Benefits, the
//      flagship product, spotlit in a black feature card directly
//      under the hero (owner direction 2026-11-05; the card now
//      also carries its NV Social Network umbrella line, owner
//      direction 2026-11-10).
//   3. The pill link row — real pill buttons centered under the
//      feature block, styled to match the artwork (gold outline,
//      black fill, gold text). In the owner's order.
//   4. About 824 — the owner's company blurb below the links, led by
//      Friends With Benefits as the keystone product.
//   5. The Queen Victoria concept showcase, then the Project Gamma
//      showcase — the superhero-android dream project (owner
//      direction 2026-11-10): plans only, so the panel carries no
//      link — there is no public app or repo to point at.
//   6. Support 824 — the donate panel closing the page (owner
//      direction 2026-11-06): project chips + amount presets + a big
//      gold Donate button into Stripe Checkout. Project Gamma is the
//      highlighted chip and the default aim (owner direction
//      2026-11-10). Until STRIPE_SECRET_KEY
//      is set on the deployment (/api/payments/config reports
//      stripeEnabled: false), the button wears an UNDER CONSTRUCTION
//      tag and stays disabled; setting the key is the only switch.

import { useEffect, useState } from 'react';

const HERO_ART = '/images/beastmode-logo-emblem.svg';

const FWB_APP_URL = 'https://nv-friends-with-benefits.dp8t78cvgc.workers.dev';

const SPORTS_APP_URL = 'https://nv-sports-app.dp8t78cvgc.workers.dev';

const HELIX_APP_URL = 'https://nv-824-helix.dp8t78cvgc.workers.dev';

const REVIEW_API_URL = 'https://api.beastmode82420.com';

const HUB_LINKS = [
  { label: 'LinkedIn', href: 'https://www.LinkedIn.com/in/beastmode82420' },
  { label: 'Biometric Screening Research', href: 'https://github.com/nds20/nv-genomic-trial-match' },
  { label: '824 Shield', href: 'https://github.com/nds20/824-shield' },
  { label: 'Shop 824', href: 'https://github.com/nds20/nv-beastmode82420' },
  { label: 'Friends With Benefits', href: FWB_APP_URL },
  { label: 'Friends With Benefits (GitHub)', href: 'https://github.com/nds20/nv-friends-with-benefits' },
  // Sports App links to the live app (like the Friends With Benefits
  // pill) and carries the cerulean highlight so it stands out in the row.
  { label: 'Sports App', href: SPORTS_APP_URL, className: 'hub-pill-sports' },
  // 824 Helix links to the live app (like the Friends With Benefits
  // and Sports App pills) and carries the cyan highlight.
  { label: '824 Helix', href: HELIX_APP_URL, className: 'hub-pill-helix' },
  // Beast Mode Code Review links to the live licensed API (like the
  // other live-product pills) and carries the sky-blue highlight.
  { label: 'Beast Mode Code Review', href: REVIEW_API_URL, className: 'hub-pill-review' },
  // Ask 824 is the hub's own AI assistant (owner direction
  // 2026-12-02): an in-page anchor to the #ask-824 section below the
  // About block, not an external link — the nav renderer below drops
  // target/rel for '#' hrefs. It carries the gold highlight.
  { label: 'Ask 824', href: '#ask-824', className: 'hub-pill-ask' },
  { label: 'Unofficial Muse AI for Windows', href: 'https://github.com/nds20/nv-unofficial-MuseAI-windows-app' },
  { label: '3D Cube Game', href: 'https://muse.ai/s/3d-cube-game-xbxt6xixyxgxwxzxvsxx/2qoD5ps4YhV1YcHPNRi6nfm4bAZTiRccuapyZZ99eaI' },
];

const DONATE_PROJECTS = [
  // Project Gamma leads the list as the highlighted project (owner
  // direction 2026-11-10) and is the default aim below.
  { slug: 'project-gamma', label: 'Project Gamma', highlight: true },
  { slug: 'sports-app', label: 'Sports App' },
  { slug: 'where-needed', label: "Where it's needed most" },
  { slug: 'friends-with-benefits', label: 'Friends With Benefits' },
  { slug: '824-shield', label: '824 Shield' },
  { slug: 'queen-victoria', label: 'Queen Victoria' },
];

const DONATE_PRESETS = [
  { cents: 824, label: '$8.24' },
  { cents: 2000, label: '$20' },
  { cents: 5000, label: '$50' },
  { cents: 10000, label: '$100' },
];

const CUSTOM = 'custom';
const DONATE_MIN_CENTS = 100;
const DONATE_MAX_CENTS = 1000000;

// Strict dollars -> cents for the custom field: digits with an
// optional 1–2 decimal part, nothing else. Returns null on any
// mismatch — an amount is never silently rounded or guessed.
function parseCustomAmount(raw) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(raw || '').trim());
  if (!match) return null;
  const cents =
    Number(match[1]) * 100 + (match[2] ? Number(match[2].padEnd(2, '0')) : 0);
  if (!Number.isSafeInteger(cents) || cents < DONATE_MIN_CENTS || cents > DONATE_MAX_CENTS) {
    return null;
  }
  return cents;
}

function formatMoney(cents) {
  const dollars = cents / 100;
  return `$${dollars.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(dollars) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function DonateSection() {
  // null = still asking the server; donations are presented dormant
  // until the config probe proves Stripe is live.
  const [stripeLive, setStripeLive] = useState(null);
  const [stats, setStats] = useState(null);
  const [project, setProject] = useState('project-gamma');
  const [preset, setPreset] = useState(824);
  const [custom, setCustom] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [returned, setReturned] = useState(null); // '1' | '0' | null

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const donated = params.get('donated');
    if (donated === '1' || donated === '0') {
      setReturned(donated);
      params.delete('donated');
      const query = params.toString();
      window.history.replaceState(
        null,
        '',
        window.location.pathname + (query ? `?${query}` : '') + window.location.hash
      );
    }
    fetch('/api/payments/config')
      .then((res) => res.json())
      .then((data) => setStripeLive(Boolean(data && data.stripeEnabled)))
      .catch(() => setStripeLive(false));
    fetch('/api/donate/stats')
      .then((res) => res.json())
      .then((data) => {
        if (data && Number.isFinite(data.totalCents) && Number.isFinite(data.donationCount)) {
          setStats(data);
        }
      })
      .catch(() => {});
  }, []);

  const live = stripeLive === true;

  async function donate() {
    setError('');
    const amountCents = preset === CUSTOM ? parseCustomAmount(custom) : preset;
    if (amountCents === null) {
      setError('Enter a custom amount between $1 and $10,000 — dollars and cents, like 25 or 25.50.');
      return;
    }
    setBusy(true);
    try {
      const response = await fetch('/api/donate/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountCents, project }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.url) {
        throw new Error(data.error || `Could not start the donation (${response.status})`);
      }
      window.location.href = data.url;
    } catch (err) {
      setError(err.message || 'Could not start the donation. Please try again.');
      setBusy(false);
    }
  }

  return (
    <section className="hub-donate" aria-labelledby="support-824">
      <div className="hub-donate-card">
        <p className="hub-feature-eyebrow">Fuel the Build</p>
        <h2 className="hub-donate-name" id="support-824">
          Support 824 BeastMode L.L.C.
        </h2>
        <p className="hub-donate-pitch">
          Right now, donations highlight Project Gamma — the superhero android
          on the drawing board. Every dollar fuels the build: Friends With
          Benefits, the Sports App, 824 Shield, and everything above. Pick a
          project, or send it where it&apos;s needed most.
        </p>

        {returned === '1' && (
          <p className="hub-donate-thanks" role="status">
            Thank you for fueling the build 💙 Your support keeps 824 BeastMode L.L.C. shipping.
          </p>
        )}
        {returned === '0' && (
          <p className="hub-donate-note" role="status">
            No worries — the door&apos;s always open.
          </p>
        )}
        {stats && stats.donationCount > 0 && (
          <p className="hub-donate-raised">
            {stats.donationCount} {stats.donationCount === 1 ? 'supporter has' : 'supporters have'}{' '}
            raised {formatMoney(stats.totalCents)} so far 💙
          </p>
        )}

        <div className="hub-donate-group">
          <span className="hub-donate-label" id="donate-project-label">
            Aim my gift at
          </span>
          <div className="hub-donate-chips" role="group" aria-labelledby="donate-project-label">
            {DONATE_PROJECTS.map((p) => (
              <button
                key={p.slug}
                type="button"
                className={p.highlight ? 'hub-donate-chip hub-donate-chip-highlight' : 'hub-donate-chip'}
                aria-pressed={project === p.slug}
                onClick={() => setProject(p.slug)}
              >
                {p.highlight && (
                  <span className="hub-donate-chip-badge" aria-hidden="true">
                    ★ Featured
                  </span>
                )}
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div className="hub-donate-group">
          <span className="hub-donate-label" id="donate-amount-label">
            Amount
          </span>
          <div className="hub-donate-chips" role="group" aria-labelledby="donate-amount-label">
            {DONATE_PRESETS.map((p) => (
              <button
                key={p.cents}
                type="button"
                className="hub-donate-chip hub-donate-chip-amount"
                aria-pressed={preset === p.cents}
                onClick={() => setPreset(p.cents)}
              >
                {p.label}
              </button>
            ))}
            <button
              type="button"
              className="hub-donate-chip hub-donate-chip-amount"
              aria-pressed={preset === CUSTOM}
              onClick={() => setPreset(CUSTOM)}
            >
              Custom
            </button>
          </div>
          {preset === CUSTOM && (
            <div className="hub-donate-custom">
              <label htmlFor="donate-custom-amount">Custom amount (USD)</label>
              <input
                id="donate-custom-amount"
                type="text"
                inputMode="decimal"
                placeholder="25.00"
                value={custom}
                onChange={(event) => {
                  setCustom(event.target.value);
                  setError('');
                }}
              />
            </div>
          )}
        </div>

        {error && (
          <p className="hub-donate-error" role="alert">
            {error}
          </p>
        )}

        <div className="hub-donate-btnwrap">
          {!live && (
            <span className="hub-donate-tag" aria-hidden="true">
              <span>Under Construction</span>
            </span>
          )}
          <button
            type="button"
            className="hub-donate-btn"
            disabled={!live || busy}
            onClick={donate}
          >
            {busy ? 'Opening Stripe…' : 'Donate'}
          </button>
        </div>
        <p className="hub-donate-helper">
          {live
            ? 'Secure checkout by Stripe.'
            : 'Donations open as soon as Stripe is hooked up — very soon.'}
        </p>
      </div>
    </section>
  );
}

// Friendly names for the live-data checks the Ask 824 agent can
// run (Phase 1, 2026-12-06): when an answer used a tool, a small
// note under it says what was checked. Tool names arrive in the
// response's toolsUsed array; anything unrecognized is skipped.
const ASK_TOOL_LABELS = {
  get_site_health: 'site health',
  list_products: 'catalog',
  get_product: 'catalog',
  search_helix_library: 'Helix Library',
  get_sale_status: 'sale status',
  list_public_products_viking: 'Viking Candles catalog',
};

function askToolNote(toolsUsed) {
  if (!Array.isArray(toolsUsed)) return '';
  const labels = [...new Set(toolsUsed.map((t) => ASK_TOOL_LABELS[t]).filter(Boolean))];
  return labels.length > 0 ? `Checked live data: ${labels.join(', ')}` : '';
}

// Ask 824 (owner direction 2026-12-02): the hub's AI assistant and
// the live proving ground for 824 Shield's AI guardrails — the API
// (POST /api/ask) screens every question for prompt injection and
// every answer for leaks before either crosses the wire, and caps
// questions per visitor. The copy here says exactly that, no more.
function AskSection() {
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState([]); // { role: 'q' | 'a', text }
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function ask(event) {
    event.preventDefault();
    const q = question.trim();
    if (!q || busy) return;
    setError('');
    setBusy(true);
    setMessages((prev) => [...prev, { role: 'q', text: q }]);
    setQuestion('');
    try {
      const response = await fetch('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: q }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 403) {
        throw new Error('824 Shield blocked that question — it looked like an attempt to bend the assistant\'s rules. Ask me something about 824 instead.');
      }
      if (response.status === 429) {
        throw new Error(data.error || 'That\'s a lot of questions — please give Ask 824 a short breather and try again soon.');
      }
      if (!response.ok || !data.answer) {
        throw new Error(data.error || `Ask 824 could not answer just now (${response.status}). Please try again.`);
      }
      setMessages((prev) => [
        ...prev,
        { role: 'a', text: data.answer, note: askToolNote(data.toolsUsed) },
      ]);
    } catch (err) {
      setError(err.message || 'Ask 824 could not answer just now. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="hub-ask" id="ask-824" aria-labelledby="ask-824-title">
      <div className="hub-ask-card">
        <p className="hub-feature-eyebrow">Live AI · Guarded by 824 Shield</p>
        <h2 className="hub-ask-name" id="ask-824-title">
          Ask 824
        </h2>
        <p className="hub-ask-pitch">
          Our AI assistant, answering questions about 824 BeastMode L.L.C. and
          its products — 824 Shield, Friends With Benefits, 824 Helix, Shop 824,
          and the rest of the roster.
        </p>

        {messages.length > 0 && (
          <div className="hub-ask-log" aria-live="polite">
            {messages.map((m, i) => (
              <p key={i} className={m.role === 'q' ? 'hub-ask-msg hub-ask-msg-q' : 'hub-ask-msg hub-ask-msg-a'}>
                {m.text}
                {m.note && <span className="hub-ask-tools">{m.note}</span>}
              </p>
            ))}
            {busy && <p className="hub-ask-msg hub-ask-msg-a hub-ask-thinking">Thinking…</p>}
          </div>
        )}

        <form className="hub-ask-form" onSubmit={ask}>
          <label className="hub-ask-label" htmlFor="ask-824-input">
            Your question
          </label>
          <div className="hub-ask-row">
            <input
              id="ask-824-input"
              type="text"
              maxLength={500}
              placeholder="What is 824 Shield?"
              value={question}
              onChange={(event) => {
                setQuestion(event.target.value);
                setError('');
              }}
            />
            <button type="submit" className="hub-ask-btn" disabled={busy || !question.trim()}>
              {busy ? 'Asking…' : 'Ask'}
            </button>
          </div>
        </form>

        {error && (
          <p className="hub-ask-error" role="alert">
            {error}
          </p>
        )}

        <p className="hub-ask-meta">
          Guarded by 824 Shield: questions are screened for prompt injection,
          answers are screened before they reach you, and asking is
          rate-limited per visitor.
        </p>
      </div>
    </section>
  );
}

export default function Hub() {
  return (
    <main className="hub-page">
      <section className="hub-lockup">
        <img className="lockup-img-builtby" src="/images/logo-builtby.svg" alt="824 — Built by BeastMode82420" />
      </section>
      <section className="hub-hero">
        <img
          src={HERO_ART}
          alt="BeastMode82420 emblem — Nicholas in Beast form"
          width="700"
          height="792"
        />
      </section>

      <section className="hub-feature" aria-labelledby="fwb-feature">
        <div className="hub-feature-card">
          <p className="hub-feature-eyebrow">The Keystone of 824 BeastMode L.L.C. · NV Social Network</p>
          <h2 className="hub-feature-name" id="fwb-feature">
            Friends With Benefits
          </h2>
          <p className="hub-feature-pitch">
            Every friend comes with benefits — skills, intros, gigs, and good company.
          </p>
          <a
            className="hub-feature-cta"
            href={FWB_APP_URL}
            target="_blank"
            rel="noreferrer"
          >
            Enter Friends With Benefits
          </a>
          <p className="hub-feature-meta">
            Live now — launched November 2026 · Coming soon to the App Store &amp;
            Google Play
          </p>
          <p className="hub-feature-meta">
            Part of the NV Social Network — the social umbrella of 824 BeastMode L.L.C.&apos;s
            Entertainment Division.
          </p>
        </div>
      </section>

      <nav className="hub-links" aria-label="824 BeastMode L.L.C. projects">
        {HUB_LINKS.map((link) => {
          // In-page anchors (Ask 824) stay in the tab; every other
          // pill is an external link and opens in a new one.
          const anchor = link.href.startsWith('#');
          return (
            <a
              key={link.label}
              className={link.className ? `hub-pill ${link.className}` : 'hub-pill'}
              href={link.href}
              {...(anchor ? {} : { target: '_blank', rel: 'noreferrer' })}
            >
              {link.label}
            </a>
          );
        })}
      </nav>

      <section className="hub-about" aria-labelledby="about-824">
        <h2 className="section-title" id="about-824">
          About 824 BeastMode L.L.C.
        </h2>
        <p>
          824 BeastMode L.L.C. is an applied AI company founded by Nicholas Smith. The name comes from
          August 24 — his wedding anniversary and his father&apos;s birthday — a date that
          stands for building things that last.
        </p>
        <p>
          The keystone of 824 BeastMode L.L.C. is{' '}
          <a href={FWB_APP_URL} target="_blank" rel="noreferrer">
            Friends With Benefits
          </a>{' '}
          — an original social platform that brings professional networking, friends
          and community, video, and photo sharing together in one place. Built on
          React and Cloudflare, protected by 824 Shield, and launched in November
          2026 — with apps for the App Store and Google Play in progress.
          Friends With Benefits is the first member of the NV Social Network —
          the social umbrella of 824 BeastMode L.L.C.&apos;s new Entertainment Division, where
          824 BeastMode L.L.C.&apos;s social products live under one roof.
        </p>
        <p>
          We build AI that earns its keep: 824 Shield, our AI-driven defense system;
          an enterprise code review engine that goes deep on everything from HTML5
          and React to Kubernetes, Terraform, and Azure DevOps — with human approval
          gates on every call; Shop 824, the 824 merchandise storefront; and the
          unofficial Muse AI app for Windows, because if the tool is good, it should
          run where you work.
        </p>
        <p>
          Also on the roster:{' '}
          <a href={SPORTS_APP_URL} target="_blank" rel="noreferrer">
            Sports App
          </a>{' '}
          — the team platform for youth sports: public team pages and a team
          directory, online player registration, a team calendar, coach and
          parent messaging, and a paperwork tracker that keeps score of
          physicals, report cards, and everything else handed in. Every team
          gets its own logo and colors, all of it run on a five-role model —
          Site Admin, Coach, Verifier, Parent, and the General Public. Live
          now, with the Irondequoit Junior Eagles as its first organization.
        </p>
        <p>
          Newest on the roster: Project Gamma — a superhero android on the
          drawing board. Gamma is a guardian by design, built around a
          Hero&apos;s Code — protect human life above all, never harm a person,
          always only do good — with the 824-AI Engine as its mind and 824
          Shield as its conscience: a moral firewall that can veto any action
          that would hurt someone. It is plans in development tonight, and
          every step of the climb is labeled honestly.
        </p>
        <p>
          And because 824 BeastMode L.L.C. thinks in machines as well as software: the Queen Victoria,
          our 824 Beastmode Concept prototype — a gloss-black widebody sedan on gold
          wheels, scissor doors up front, and a Kai-blue-stitched cockpit. Her
          showcase is below.
        </p>
        <p>
          No vaporware. No hype decks. Just applied intelligence — built bold, shipped
          for real.
        </p>
      </section>

      <AskSection />

      <section className="hub-concept" aria-labelledby="queen-victoria">
        <div className="hub-concept-card">
          <p className="hub-feature-eyebrow">The 824 Beastmode Concept</p>
          <h2 className="hub-concept-name" id="queen-victoria">
            Queen Victoria
          </h2>
          <p className="hub-concept-pitch">
            Our concept prototype — gloss black, gold wheels, scissor doors, and
            Kai blue running through the cockpit like a current.
          </p>
          <img
            className="hub-concept-img"
            src="/images/queen-victoria-exterior.svg"
            alt="824 Beastmode Concept — the Queen Victoria prototype exterior: gloss-black widebody sedan with gold wheels and scissor doors open, front and rear views"
            width="1206"
            height="679"
            loading="lazy"
          />
          <img
            className="hub-concept-img"
            src="/images/queen-victoria-interior.svg"
            alt="Inside Beastmode — the Queen Victoria cockpit with 824 touchscreen and Kai-blue ambient lighting, rear seats, and trunk with 824 bags and lacrosse sticks"
            width="1206"
            height="679"
            loading="lazy"
          />
        </div>
      </section>

      <section className="hub-concept" aria-labelledby="project-gamma">
        <div className="hub-concept-card">
          <p className="hub-feature-eyebrow">The Dream Project</p>
          <h2 className="hub-concept-name" id="project-gamma">
            Project Gamma
          </h2>
          <p className="hub-concept-pitch">
            A superhero android, designed the 824 way. Gamma is a guardian
            android on the drawing board tonight: a humanoid protector built
            around a Hero&apos;s Code — protect human life above all, never
            harm a person, always only do good, and a human override that
            always wins. Its mind will be the 824-AI Engine; its conscience,
            824 Shield — the same Shield that guards this site, serving as a
            moral firewall that can veto any action that would hurt someone.
            Every power in the plan is honestly labeled — what exists today,
            what&apos;s in development, and what&apos;s still movie-level. The
            roadmap climbs from plans to simulation to a desktop prototype to
            a rolling helper to the full humanoid. Phase by phase, real by
            real.
          </p>
          <img
            className="hub-concept-img hub-gamma-img"
            src="/images/gamma-concept-art.svg"
            alt="Project Gamma concept art — a black-and-gold armored android with a cape and 824 across its chest"
            width="1024"
            height="1536"
            loading="lazy"
          />
          <p className="hub-gamma-meta">Announced November 2026 — plans in development.</p>
        </div>
      </section>

      <section className="hub-concept" aria-labelledby="beast-mode-code-review">
        <div className="hub-concept-card">
          <p className="hub-feature-eyebrow">Licensed Agent Skill · Live Now</p>
          <h2 className="hub-concept-name" id="beast-mode-code-review">
            Beast Mode Code Review
          </h2>
          <p className="hub-concept-pitch">
            The 824 code review engine, packaged as a licensed agent skill.
            A buyer&apos;s agent sends a pull request or a diff to the live
            API, and the review brain — which lives server-side, never in the
            buyer&apos;s hands — reads it across correctness, security, data
            safety, and accessibility. Every finding comes back rated
            Blocker, Major, Minor, or Nit, under one plain verdict: Ship it,
            Fix first, or Blocked. Access is license-key gated with monthly
            quotas, and fixes only ever happen behind a human approval gate —
            the skill never merges on its own. It is the same review
            discipline that guards the 824 fleet, now working for other
            people&apos;s code.
          </p>
          <a
            className="hub-feature-cta"
            href={REVIEW_API_URL}
            target="_blank"
            rel="noreferrer"
          >
            Visit the live API
          </a>
          <p className="hub-gamma-meta">Live at api.beastmode82420.com · First founder key issued November 2026</p>
        </div>
      </section>

      <DonateSection />
    </main>
  );
}
