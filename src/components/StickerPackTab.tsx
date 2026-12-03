import { Fragment, useEffect, useMemo, useState } from "react";
import { emojiMatchesQuery } from "../lib/emojiData";
import { openExternalUrl } from "../lib/externalOpen";
import {
  installNamedPack,
  installPackFromImages,
  installPackFromLink,
  installPackFromZipPick,
  pickStickerImages,
  shareStickerPack,
  type PackInstallOutcome,
} from "../lib/stickerPackImport";
import {
  cachedStickerPacks,
  listStickerPacks,
  removeStickerPack,
  subscribeStickerPacks,
} from "../lib/stickerPackStore";
import {
  stickerMimeType,
  stickerPackSections,
  SUGGESTED_STICKER_SOURCES,
  type ParsedStickerPack,
  type StickerPackMeta,
} from "../lib/stickerPacks";
import { STICKER_EMOJIS, stickerSvgUrl } from "../lib/twemoji";
import type { PackStickerRef } from "../lib/types";
import { ContextMenu } from "./ContextMenu";
import { Dialog } from "./Dialog";
import { MoreVertIcon } from "./icons";
import { StickerArt } from "./StickerArt";

/**
 * Sticker tab, Round B: the built-in Relay pack (the 38 Twemoji,
 * as before) plus every installed pack as its own section — all
 * sections alphabetical by title, Relay sorted in among the
 * installed packs (not pinned first), cover + title + count in
 * the section header, a 3-dot menu (View / Share / Remove, the
 * desktop glass mini-menu) on custom packs, and a + button
 * opening the install flow (Signal link, ZIP, own images —
 * mobile's three sources).
 * Tapping any sticker stages it for send, like a GIF.
 *
 * Search filters the Relay stickers by keyword (as before) and
 * pack stickers by their emoji / pack title.
 */
export function StickerPackTab({
  onSelectSticker,
}: {
  onSelectSticker: (emoji: string, pack?: PackStickerRef) => void;
}) {
  const [query, setQuery] = useState("");
  const [packs, setPacks] = useState<StickerPackMeta[]>(() =>
    cachedStickerPacks(),
  );
  const [menu, setMenu] = useState<{
    pack: StickerPackMeta;
    x: number;
    y: number;
  } | null>(null);
  const [viewPack, setViewPack] = useState<StickerPackMeta | null>(null);
  const [removePack, setRemovePack] = useState<StickerPackMeta | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void listStickerPacks().then((loaded) => {
        if (!cancelled) setPacks(loaded);
      });
    };
    refresh();
    const unsubscribe = subscribeStickerPacks(refresh);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const trimmed = query.trim();
  const relayStickers = useMemo(() => {
    if (!trimmed) return STICKER_EMOJIS;
    return STICKER_EMOJIS.filter((e) => emojiMatchesQuery(e, trimmed));
  }, [trimmed]);

  const visiblePacks = useMemo(() => {
    if (!trimmed) {
      return packs.map((pack) => ({
        title: pack.title,
        pack,
        items: pack.items,
      }));
    }
    const lower = trimmed.toLowerCase();
    return packs
      .map((pack) => ({
        title: pack.title,
        pack,
        items: pack.title.toLowerCase().includes(lower)
          ? pack.items
          : pack.items.filter((item) => item.emoji.includes(trimmed)),
      }))
      .filter(({ items }) => items.length > 0);
  }, [packs, trimmed]);

  // Relay sorts in among the installed packs by title; it drops
  // out only when search filters its stickers to none.
  const sections = stickerPackSections(
    visiblePacks,
    relayStickers.length > 0,
  );

  const selectPackSticker = (pack: StickerPackMeta, file: string, emoji: string) => {
    onSelectSticker(emoji, {
      packId: pack.id,
      file,
      emoji,
      mimeType: stickerMimeType(file),
    });
  };

  const showOutcome = (outcome: PackInstallOutcome) => {
    if ("cancelled" in outcome && outcome.cancelled) return;
    setNotice(outcome.message);
  };

  return (
    <>
      <div className="picker-search-wrap sticker-search-wrap">
        <input
          className="picker-search"
          type="search"
          placeholder="Search stickers"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          aria-label="Search stickers"
        />
        <button
          type="button"
          className="sticker-add-button"
          onClick={() => setInstallOpen(true)}
          aria-label="Add sticker pack"
          title="Add sticker pack"
        >
          +
        </button>
      </div>
      {notice !== null && (
        <p className="sticker-pack-notice" role="status">
          {notice}
        </p>
      )}
      <div className="sticker-scroll">
        {sections.map((section) => {
          if (section.kind === "built-in") {
            return (
              <Fragment key="section-built-in">
                <h3 className="emoji-section-header sticker-pack-header">
                  <span>{section.title}</span>
                </h3>
                <div className="sticker-grid sticker-pack-grid">
                  {relayStickers.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      className="sticker-button"
                      onClick={() => onSelectSticker(emoji)}
                      aria-label={`Send sticker ${emoji}`}
                      title={emoji}
                    >
                      <img
                        src={stickerSvgUrl(emoji)}
                        alt={emoji}
                        loading="lazy"
                      />
                    </button>
                  ))}
                </div>
              </Fragment>
            );
          }
          const { pack, items } = section.pack;
          return (
            <Fragment key={`section-${pack.id}`}>
              <div className="sticker-pack-header">
                <StickerArt
                  packId={pack.id}
                  file={pack.coverFile}
                  emoji={
                    pack.items.find((item) => item.file === pack.coverFile)
                      ?.emoji ?? "😀"
                  }
                  className="sticker-pack-cover"
                />
                <span className="sticker-pack-title">{pack.title}</span>
                <span className="sticker-pack-count">
                  {pack.items.length}{" "}
                  {pack.items.length === 1 ? "sticker" : "stickers"}
                </span>
                <span className="picker-tabs-spacer" />
                <button
                  type="button"
                  className="icon-button sticker-pack-menu-button"
                  aria-label={`Pack options for ${pack.title}`}
                  title="Pack options"
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    setMenu({ pack, x: rect.right, y: rect.bottom });
                  }}
                >
                  <MoreVertIcon size={20} />
                </button>
              </div>
              <div className="sticker-grid sticker-pack-grid">
                {items.map((item) => (
                  <button
                    key={item.file}
                    type="button"
                    className="sticker-button"
                    onClick={() =>
                      selectPackSticker(pack, item.file, item.emoji)
                    }
                    aria-label={`Send sticker ${item.emoji} from ${pack.title}`}
                    title={item.emoji}
                  >
                    <StickerArt
                      packId={pack.id}
                      file={item.file}
                      emoji={item.emoji}
                      className="sticker-pack-art"
                    />
                  </button>
                ))}
              </div>
            </Fragment>
          );
        })}
        {sections.length === 0 && (
          <p className="picker-stub-text sticker-no-results">
            No stickers match that search.
          </p>
        )}
      </div>

      {menu !== null && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          alignRight
          onClose={() => setMenu(null)}
          items={[
            {
              label: "View pack",
              onSelect: () => setViewPack(menu.pack),
            },
            {
              label: "Share pack",
              onSelect: () => {
                void shareStickerPack(menu.pack.id, menu.pack.title).then(
                  showOutcome,
                );
              },
            },
            {
              label: "Remove pack",
              destructive: true,
              onSelect: () => setRemovePack(menu.pack),
            },
          ]}
        />
      )}

      {viewPack !== null && (
        <Dialog
          title={viewPack.title}
          confirmLabel="Remove pack"
          destructive
          cancelLabel="Close"
          onConfirm={() => setRemovePack(viewPack)}
          onClose={() => setViewPack(null)}
        >
          <div className="sticker-pack-view-head">
            <StickerArt
              packId={viewPack.id}
              file={viewPack.coverFile}
              emoji={
                viewPack.items.find((item) => item.file === viewPack.coverFile)
                  ?.emoji ?? "😀"
              }
              className="sticker-pack-view-cover"
            />
            <p className="dialog-body">
              {viewPack.items.length}{" "}
              {viewPack.items.length === 1 ? "sticker" : "stickers"}
              {viewPack.author ? ` · by ${viewPack.author}` : ""}
            </p>
          </div>
          <p className="dialog-body">Tap a sticker to send it.</p>
          <div className="sticker-grid sticker-pack-view-grid">
            {viewPack.items.map((item) => (
              <button
                key={item.file}
                type="button"
                className="sticker-button"
                onClick={() => {
                  setViewPack(null);
                  selectPackSticker(viewPack, item.file, item.emoji);
                }}
                aria-label={`Send sticker ${item.emoji} from ${viewPack.title}`}
                title={item.emoji}
              >
                <StickerArt
                  packId={viewPack.id}
                  file={item.file}
                  emoji={item.emoji}
                  className="sticker-pack-art"
                />
              </button>
            ))}
          </div>
        </Dialog>
      )}

      {removePack !== null && (
        <Dialog
          title="Remove pack?"
          body={`“${removePack.title}” will be removed from this computer. Stickers already sent aren't affected.`}
          confirmLabel="Remove pack"
          destructive
          onConfirm={() => {
            void removeStickerPack(removePack.id);
            setViewPack(null);
          }}
          onClose={() => setRemovePack(null)}
        />
      )}

      {installOpen && (
        <InstallPackDialog
          onClose={() => setInstallOpen(false)}
          onOutcome={(outcome) => {
            showOutcome(outcome);
            if (outcome.ok) setInstallOpen(false);
          }}
        />
      )}
    </>
  );
}

/**
 * The install flow (the + button): paste a Signal link, pick a
 * `.zip`, or pick images to assemble a pack — plus the suggested
 * sources. A Telegram link gets the convert-first guidance from
 * the install outcome, like mobile.
 */
function InstallPackDialog({
  onClose,
  onOutcome,
}: {
  onClose: () => void;
  onOutcome: (outcome: PackInstallOutcome) => void;
}) {
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imagePaths, setImagePaths] = useState<string[] | null>(null);
  const [packName, setPackName] = useState("");
  // A nameless pack waiting on its name field: assembled but NOT
  // installed. Confirm installs it under the chosen name; Cancel
  // drops it and aborts the import. While it waits, the other
  // sources are disabled (mobile shows a modal name dialog).
  const [pendingName, setPendingName] = useState<{
    pending: ParsedStickerPack;
    draft: string;
  } | null>(null);

  const run = async (work: () => Promise<PackInstallOutcome>) => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await work();
      if (!outcome.ok && "needsName" in outcome && outcome.needsName) {
        setPendingName({ pending: outcome.pending, draft: outcome.suggestedName });
      } else if (!outcome.ok && !("cancelled" in outcome && outcome.cancelled)) {
        setError(outcome.message);
      } else {
        onOutcome(outcome);
      }
    } finally {
      setBusy(false);
    }
  };

  const naming = pendingName !== null;

  return (
    <Dialog title="Add sticker pack" cancelLabel="Close" onClose={onClose}>
      <div className="sticker-install">
        <label className="sticker-install-label" htmlFor="sticker-pack-link">
          Paste a pack link (signal.art)
        </label>
        <div className="sticker-install-row">
          <input
            id="sticker-pack-link"
            className="picker-search"
            type="text"
            placeholder="https://signal.art/addstickers/#pack_id=…"
            value={link}
            disabled={busy || naming}
            onChange={(e) => setLink(e.currentTarget.value)}
          />
          <button
            type="button"
            className="dialog-button primary"
            disabled={busy || naming || link.trim() === ""}
            onClick={() => void run(() => installPackFromLink(link))}
          >
            Load pack
          </button>
        </div>
        <div className="sticker-install-row">
          <button
            type="button"
            className="dialog-button secondary"
            disabled={busy || naming}
            onClick={() => void run(installPackFromZipPick)}
          >
            Choose pack (.zip)
          </button>
          <button
            type="button"
            className="dialog-button secondary"
            disabled={busy || naming}
            onClick={() => {
              void pickStickerImages().then((picked) => {
                if ("paths" in picked) {
                  setImagePaths(picked.paths);
                  setError(null);
                }
              });
            }}
          >
            Choose images
          </button>
        </div>
        {imagePaths !== null && (
          <div className="sticker-install-row">
            <input
              className="picker-search"
              type="text"
              placeholder="Pack name"
              value={packName}
              disabled={busy || naming}
              aria-label="Pack name"
              onChange={(e) => setPackName(e.currentTarget.value)}
            />
            <button
              type="button"
              className="dialog-button primary"
              disabled={busy || naming || packName.trim() === ""}
              onClick={() =>
                void run(() => installPackFromImages(imagePaths, packName))
              }
            >
              Add pack
            </button>
          </div>
        )}
        {pendingName !== null && (
          <>
            <p className="sticker-install-label">Name your pack</p>
            <p className="dialog-body">
              This pack doesn't have a name. Give it one, or keep the
              suggested name.
            </p>
            <div className="sticker-install-row">
              <input
                className="picker-search"
                type="text"
                placeholder="Pack name"
                value={pendingName.draft}
                disabled={busy}
                autoFocus
                aria-label="Pack name"
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) =>
                  setPendingName({ ...pendingName, draft: e.currentTarget.value })
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" && pendingName.draft.trim() !== "") {
                    void run(() =>
                      installNamedPack(pendingName.pending, pendingName.draft),
                    );
                  }
                }}
              />
              <button
                type="button"
                className="dialog-button primary"
                disabled={busy || pendingName.draft.trim() === ""}
                onClick={() =>
                  void run(() =>
                    installNamedPack(pendingName.pending, pendingName.draft),
                  )
                }
              >
                Add pack
              </button>
              <button
                type="button"
                className="dialog-button secondary"
                disabled={busy}
                onClick={() => {
                  // Abort the import: nothing was installed.
                  setPendingName(null);
                  setError(null);
                }}
              >
                Cancel
              </button>
            </div>
          </>
        )}
        {busy && <p className="dialog-body">Adding pack…</p>}
        {error !== null && (
          <p className="dialog-body sticker-install-error" role="alert">
            {error}
          </p>
        )}
        <p className="sticker-install-label">Find packs</p>
        <ul className="sticker-install-sources">
          {SUGGESTED_STICKER_SOURCES.map((url) => (
            <li key={url}>
              <button
                type="button"
                className="sticker-install-source"
                onClick={() => void openExternalUrl(url).catch(() => {})}
              >
                {url.replace(/^https:\/\//, "").replace(/\/$/, "")}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}
