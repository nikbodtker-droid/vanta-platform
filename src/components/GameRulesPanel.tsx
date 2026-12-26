import { Fragment, useEffect, useId, useState, type ReactNode } from 'react';
import { BookOpen, ShieldCheck } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { officialTiebreaker } from '../lib/platform';
import { relativeTime } from '../lib/format';
import {
  RULEBOOK_QUICK_PILLS,
  formatRulebookContent,
  isSportsGame,
  rulebookFor,
  sectionQuickKey,
} from '../lib/rulebooks';

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g);
  return parts.filter((part) => part.length > 0).map((part, index) => {
    const key = `${keyPrefix}-${index}`;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={key}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      return <em key={key}>{part.slice(1, -1)}</em>;
    }
    return <Fragment key={key}>{part}</Fragment>;
  });
}

interface RulebookListItems {
  text: string;
  children: string[];
}

/**
 * Renders the Owner-authored markdown-lite rule text: blank-line paragraphs,
 * "- " bullets, indented "  - " sub-bullets, **bold** and *italic*.
 */
function RulebookBody({ content, blockKey }: { content: string; blockKey: string }) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];
  let list: Array<{ depth: number; text: string }> = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push(
      <p key={`${blockKey}-p-${blocks.length}`}>
        {renderInline(paragraph.join(' '), `${blockKey}-p-${blocks.length}`)}
      </p>,
    );
    paragraph = [];
  };

  const flushList = () => {
    if (list.length === 0) return;
    const roots: RulebookListItems[] = [];
    list.forEach((item) => {
      if (item.depth === 0 || roots.length === 0) {
        roots.push({ text: item.text, children: [] });
      } else {
        roots[roots.length - 1].children.push(item.text);
      }
    });
    const listKey = `${blockKey}-ul-${blocks.length}`;
    blocks.push(
      <ul key={listKey} className="rulebook-list">
        {roots.map((item, index) => (
          <li key={`${listKey}-${index}`}>
            {renderInline(item.text, `${listKey}-${index}`)}
            {item.children.length > 0 && (
              <ul className="rulebook-sublist">
                {item.children.map((child, childIndex) => (
                  <li key={`${listKey}-${index}-${childIndex}`}>
                    {renderInline(child, `${listKey}-${index}-${childIndex}`)}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>,
    );
    list = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }
    const bullet = rawLine.match(/^(\s*)[-*]\s+(.*)$/);
    if (bullet) {
      flushParagraph();
      const indent = bullet[1].replace(/\t/g, '  ').length;
      list.push({ depth: indent >= 2 ? 1 : 0, text: bullet[2].trim() });
      continue;
    }
    flushList();
    paragraph.push(trimmed);
  }
  flushParagraph();
  flushList();

  return <div className="rulebook-body">{blocks}</div>;
}

interface GameRulesPanelProps {
  gameId: string;
  formatName: string;
  /** Format's official tiebreaker (defaults to the live format config). */
  officialTiebreaker?: string;
  /** Denser scrollable card for Accept screens (Scouting and entry confirmation). */
  compact?: boolean;
  className?: string;
}

/**
 * Live Game Rules panel powered by the Owner's Master Game Rulebooks.
 * Shown expanded in every active Match Room and Accept screen.
 */
export function GameRulesPanel({
  gameId,
  formatName,
  officialTiebreaker: tiebreakerOverride,
  compact = false,
  className = '',
}: GameRulesPanelProps) {
  const { db, gameOf, formatOf } = useApp();
  const baseId = `gr-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const game = gameOf(gameId);
  const formatDef = formatOf(gameId, formatName);
  const gameName = game?.name ?? gameId;
  const tiebreaker = tiebreakerOverride ?? officialTiebreaker(formatDef);
  const { rulebook, isFallback } = rulebookFor(db, gameId, formatName);
  const [activePill, setActivePill] = useState<string | null>(null);

  useEffect(() => {
    setActivePill(null);
  }, [rulebook.id, rulebook.version]);

  // Always keep the four required pills visible; stable section keys survive Owner title edits.
  const quickPills = RULEBOOK_QUICK_PILLS.map((pill) => ({
    label: pill.label,
    index: rulebook.sections.findIndex((section) => sectionQuickKey(section) === pill.key),
  }));

  const jumpToSection = (label: string, index: number) => {
    if (index < 0) return;
    setActivePill(label);
    const target = document.getElementById(`${baseId}-sec-${index}`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target?.focus({ preventScroll: true });
  };

  const sourceLabel = isFallback
    ? 'Master Default Template'
    : rulebook.source === 'preloaded'
      ? 'Preloaded Official Rulebook'
      : 'Owner-Published Rulebook';

  return (
    <section
      className={`glass-panel game-rules-panel ${compact ? 'compact' : ''} ${className}`.trim()}
      aria-labelledby={`${baseId}-title`}
      id={`${baseId}-panel`}
    >
      <header className="game-rules-head">
        <div className="game-rules-title-wrap">
          <span className="eyebrow game-rules-eyebrow">
            <BookOpen size={13} /> GAME RULES // MASTER RULEBOOK
            <span className={`gr-source-pill ${isFallback ? 'fallback' : ''}`}>
              {sourceLabel} · v{rulebook.version}
            </span>
          </span>
          <h2 id={`${baseId}-title`}>
            {gameName} <span>Game Rules</span>
          </h2>
          <p className="game-rules-meta">
            {formatName} ·{' '}
            {isSportsGame(gameId) ? (
              <>
                Tie rule: <strong>Redo the match — games cannot end in a tie</strong>
              </>
            ) : (
              <>
                Official tiebreaker: <strong>{tiebreaker}</strong>
              </>
            )}
            {rulebook.publishedAt ? (
              <>
                {' '}
                · Published {relativeTime(rulebook.publishedAt)}
                {rulebook.publishedBy ? ` by ${rulebook.publishedBy}` : ''}
              </>
            ) : (
              ' · Live from Owner Settings → Master Game Rulebooks'
            )}
          </p>
        </div>

        <span className="rules-auto-note" role="note">
          <ShieldCheck size={14} /> No confirmation click needed — rules apply automatically
        </span>
      </header>

      <nav className="game-rules-pills" aria-label="Game rules quick sections">
        <span className="game-rules-pills-label">JUMP TO</span>
        {quickPills.map((pill) => (
          <button
            key={pill.label}
            type="button"
            className={`game-rules-pill ${activePill === pill.label ? 'active' : ''}`}
            aria-controls={pill.index >= 0 ? `${baseId}-sec-${pill.index}` : undefined}
            disabled={pill.index < 0}
            title={
              pill.index < 0
                ? `${pill.label} is not a section in the current published rulebook.`
                : `Jump to ${pill.label}`
            }
            onClick={() => jumpToSection(pill.label, pill.index)}
          >
            {pill.label}
          </button>
        ))}
      </nav>

      <div
        className="game-rules-sections"
        tabIndex={compact ? 0 : undefined}
        role={compact ? 'region' : undefined}
        aria-label={compact ? `${gameName} game rules sections — scroll for all rules` : undefined}
      >
        {rulebook.sections.map((section, index) => {
          const sectionId = `${baseId}-sec-${index}`;
          const content = formatRulebookContent(section.content, {
            game: gameName,
            format: formatName,
            tiebreaker,
          });
          return (
            <article
              key={section.id}
              id={sectionId}
              className={`game-rule-section ${
                activePill && quickPills.some((pill) => pill.label === activePill && pill.index === index)
                  ? 'is-target'
                  : ''
              }`.trim()}
              tabIndex={-1}
            >
              <h3>
                <span className="game-rule-num">{String(index + 1).padStart(2, '0')}</span>
                {section.title}
              </h3>
              <RulebookBody content={content} blockKey={`${baseId}-${section.id}`} />
            </article>
          );
        })}
      </div>

      <footer className="game-rules-foot">
        <span>
          <ShieldCheck size={13} /> Owner-published rules update every {gameName} Match Room live. Current version: v
          {rulebook.version}.
        </span>
      </footer>
    </section>
  );
}
