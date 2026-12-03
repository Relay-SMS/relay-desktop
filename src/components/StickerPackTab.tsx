import { Fragment, useEffect, useMemo, useState } from "react";
import { emojiMatchesQuery } from "../lib/emojiData";
import { openExternalUrl } from "../lib/externalOpen";
import {
  installNamedPack,
  installPackFromImageEntries,
  installPackFromLink,
  installPackFromZipPick,
  pickStickerImages,
  readPickedStickerImages,
  shareStickerPack,
  type PackInstallOutcome,
  type PickedStickerImage,
} from "../lib/stickerPackImport";
import {
  cachedStickerPacks,
  hasManualPackOrder,
  listStickerPacks,
  removeStickerPack,
  renameStickerPack,
  reorderStickerPacks,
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
import {
  CreateIcon,
  FolderOpenOutlineIcon,
  ImagesIcon,
  MoreVertIcon,
  TrashIcon,
} from "./icons";
import { StickerArt } from "./StickerArt";

/**
 * Sticker tab, Round B: the built-in Relay pack (the 38 Twemoji,
 * as before) plus every installed pack as its own section — all
 * sections alphabetical by title (a manual drag order from the
 * manage popup overrides it), Relay sorted in among the
 * installed packs (not pinned first), cover + title + count in
 * the section header, a 3-dot menu (View / Send / Rename /
 * Remove, the desktop glass mini-menu) on custom packs, and a
 * + button opening the manage popup matching mobile's packs
 * screen (URL + help, Add pack / Add images cards, installed
 * packs with drag reorder).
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
  const [renamePack, setRenamePack] = useState<StickerPackMeta | null>(null);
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
    hasManualPackOrder() && !trimmed,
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
              label: "Send pack",
              onSelect: () => {
                void shareStickerPack(menu.pack.id, menu.pack.title).then(
                  showOutcome,
                );
              },
            },
            {
              label: "Rename pack",
              onSelect: () => setRenamePack(menu.pack),
            },
            {
              label: "Remove pack",
              destructive: true,
              onSelect: () => setRemovePack(menu.pack),
            },
          ]}
        />
      )}

      {installOpen && (
        <ManagePacksDialog
          packs={packs}
          onClose={() => setInstallOpen(false)}
          onOutcome={showOutcome}
          onViewPack={setViewPack}
          onSendPack={(pack) => {
            void shareStickerPack(pack.id, pack.title).then(showOutcome);
          }}
          onRenamePack={setRenamePack}
          onRemovePack={setRemovePack}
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

      {renamePack !== null && (
        <RenamePackDialog
          pack={renamePack}
          onClose={() => setRenamePack(null)}
          onSave={(title) => {
            void renameStickerPack(renamePack.id, title);
            setRenamePack(null);
          }}
        />
      )}

    </>
  );
}

/**
 * The add-sticker popup, matching mobile's packs screen
 * (Kristin 2026-12-03): URL pill with the ? explainer inside and
 * the blue circular + beside it, Add pack / Add images cards
 * (selected = blue, white icon, white text at 50%), the staged
 * add-images rows (name the pack, tap to change emoji or rename,
 * trash asks first, Add pack disabled until named), then the
 * installed packs with drag reorder (manual order overrides
 * alphabetical) and the same 3-dot menu as the tab
 * (View / Send / Rename / Remove).
 */
function ManagePacksDialog({
  packs,
  onClose,
  onOutcome,
  onViewPack,
  onSendPack,
  onRenamePack,
  onRemovePack,
}: {
  packs: StickerPackMeta[];
  onClose: () => void;
  onOutcome: (outcome: PackInstallOutcome) => void;
  onViewPack: (pack: StickerPackMeta) => void;
  onSendPack: (pack: StickerPackMeta) => void;
  onRenamePack: (pack: StickerPackMeta) => void;
  onRemovePack: (pack: StickerPackMeta) => void;
}) {
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [selectedCard, setSelectedCard] = useState<"zip" | "images" | null>(
    null,
  );
  const [picked, setPicked] = useState<PickedStickerImage[]>([]);
  const [packName, setPackName] = useState("");
  const [emojiTarget, setEmojiTarget] = useState<number | null>(null);
  const [renameTarget, setRenameTarget] = useState<number | null>(null);
  const [removeTarget, setRemoveTarget] = useState<number | null>(null);
  const [menu, setMenu] = useState<{
    pack: StickerPackMeta;
    x: number;
    y: number;
  } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [ordered, setOrdered] = useState<StickerPackMeta[]>(packs);
  // A nameless pack waiting on its name field: assembled but NOT
  // installed. Confirm installs it under the chosen name; Cancel
  // drops it and aborts the import.
  const [pendingName, setPendingName] = useState<{
    pending: ParsedStickerPack;
    draft: string;
  } | null>(null);

  useEffect(() => {
    if (dragId === null) setOrdered(packs);
  }, [packs, dragId]);

  const run = async (work: () => Promise<PackInstallOutcome>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const outcome = await work();
      if (!outcome.ok && "needsName" in outcome && outcome.needsName) {
        setPendingName({
          pending: outcome.pending,
          draft: outcome.suggestedName,
        });
      } else if (
        !outcome.ok &&
        !("cancelled" in outcome && outcome.cancelled)
      ) {
        setError(outcome.message);
      } else if (outcome.ok) {
        setNotice(outcome.message);
        setLink("");
        setPicked([]);
        setPackName("");
        setPendingName(null);
        onOutcome(outcome);
      }
    } finally {
      setBusy(false);
    }
  };

  const naming = pendingName !== null;

  const pickImages = async () => {
    const result = await pickStickerImages();
    if (!("paths" in result)) return;
    const staged = await readPickedStickerImages(result.paths);
    if (staged.length === 0) {
      setError("No usable stickers were found.");
      return;
    }
    setError(null);
    setPicked(staged);
  };

  const moveDragged = (overId: string) => {
    if (dragId === null || dragId === overId) return;
    setOrdered((current) => {
      const from = current.findIndex((p) => p.id === dragId);
      const to = current.findIndex((p) => p.id === overId);
      if (from === -1 || to === -1) return current;
      const next = [...current];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  return (
    <Dialog
      title="Sticker packs"
      cancelLabel="Close"
      className="sticker-manage-card"
      onClose={onClose}
    >
      <div className="sticker-manage">
        <div className="sticker-manage-url-row">
          <div className="sticker-manage-url-pill">
            <input
              className="sticker-manage-url"
              type="text"
              placeholder="Sticker pack URL…"
              value={link}
              disabled={busy || naming}
              aria-label="Sticker pack URL"
              onChange={(e) => setLink(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && link.trim() !== "" && !busy) {
                  void run(() => installPackFromLink(link));
                }
              }}
            />
            <button
              type="button"
              className="sticker-manage-help"
              aria-label="Where to find sticker packs"
              title="Where to find sticker packs"
              onClick={() => setHelpOpen(true)}
            >
              ?
            </button>
          </div>
          <button
            type="button"
            className="sticker-manage-plus"
            aria-label="Add pack from URL"
            title="Add pack from URL"
            disabled={busy || naming || link.trim() === ""}
            onClick={() => void run(() => installPackFromLink(link))}
          >
            +
          </button>
        </div>

        <div className="sticker-manage-cards">
          <button
            type="button"
            className={`sticker-manage-card-button${selectedCard === "zip" ? " selected" : ""}`}
            disabled={busy || naming}
            aria-pressed={selectedCard === "zip"}
            onClick={() => {
              setSelectedCard("zip");
              void run(installPackFromZipPick);
            }}
          >
            <FolderOpenOutlineIcon size={26} />
            <span>Add pack</span>
          </button>
          <button
            type="button"
            className={`sticker-manage-card-button${selectedCard === "images" ? " selected" : ""}`}
            disabled={busy || naming}
            aria-pressed={selectedCard === "images"}
            onClick={() => {
              setSelectedCard("images");
              void pickImages();
            }}
          >
            <ImagesIcon size={26} />
            <span>Add images</span>
          </button>
        </div>

        {picked.length > 0 && (
          <>
            <input
              className="picker-search sticker-manage-name"
              type="text"
              placeholder="Name your pack…"
              value={packName}
              disabled={busy || naming}
              aria-label="Name your pack"
              onChange={(e) => setPackName(e.currentTarget.value)}
            />
            <p className="sticker-manage-heading">
              Tap to change emoji or rename
            </p>
            <div className="sticker-manage-rows">
              {picked.map((image, index) => (
                <div className="sticker-manage-row" key={`${image.name}-${index}`}>
                  <button
                    type="button"
                    className="sticker-manage-trash"
                    aria-label={`Remove ${image.name}`}
                    title="Remove sticker"
                    onClick={() => setRemoveTarget(index)}
                  >
                    <TrashIcon size={20} />
                  </button>
                  <PickedThumb image={image} />
                  <button
                    type="button"
                    className="sticker-manage-filename"
                    title="Rename sticker"
                    onClick={() => setRenameTarget(index)}
                  >
                    <span>{image.name}</span>
                    <CreateIcon size={14} />
                  </button>
                  <span className="picker-tabs-spacer" />
                  <button
                    type="button"
                    className="sticker-manage-emoji"
                    aria-label={`Change emoji for ${image.name}`}
                    title="Change emoji"
                    onClick={() => setEmojiTarget(index)}
                  >
                    {image.emoji}
                  </button>
                </div>
              ))}
            </div>
            <button
              type="button"
              className="sticker-manage-add"
              disabled={busy || naming || packName.trim() === ""}
              onClick={() =>
                void run(() => installPackFromImageEntries(picked, packName))
              }
            >
              Add pack
            </button>
          </>
        )}

        {pendingName !== null && (
          <>
            <p className="sticker-manage-heading">Name your pack</p>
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
        {notice !== null && (
          <p className="dialog-body" role="status">
            {notice}
          </p>
        )}
        {error !== null && (
          <p className="dialog-body sticker-install-error" role="alert">
            {error}
          </p>
        )}

        <p className="sticker-manage-heading">Installed packs</p>
        <div className="sticker-manage-rows">
          {ordered.map((pack) => (
            <div
              className={`sticker-manage-row${dragId === pack.id ? " dragging" : ""}`}
              key={pack.id}
              onDragOver={(e) => {
                e.preventDefault();
                moveDragged(pack.id);
              }}
              onDrop={(e) => e.preventDefault()}
            >
              <span
                className="sticker-manage-drag"
                draggable
                role="button"
                aria-label={`Drag to reorder ${pack.title}`}
                title="Drag to reorder"
                onDragStart={(e) => {
                  setDragId(pack.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", pack.id);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  void reorderStickerPacks(ordered.map((p) => p.id));
                }}
              >
                <span />
                <span />
                <span />
              </span>
              <StickerArt
                packId={pack.id}
                file={pack.coverFile}
                emoji={
                  pack.items.find((item) => item.file === pack.coverFile)
                    ?.emoji ?? "😀"
                }
                className="sticker-manage-cover"
              />
              <span className="sticker-manage-pack-text">
                <span className="sticker-manage-pack-title">{pack.title}</span>
                <span className="sticker-manage-pack-count">
                  {pack.items.length}{" "}
                  {pack.items.length === 1 ? "sticker" : "stickers"}
                </span>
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
          ))}
          {ordered.length === 0 && (
            <p className="dialog-body">No packs installed yet.</p>
          )}
        </div>
      </div>

      {menu !== null && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          alignRight
          onClose={() => setMenu(null)}
          items={[
            { label: "View pack", onSelect: () => onViewPack(menu.pack) },
            { label: "Send pack", onSelect: () => onSendPack(menu.pack) },
            { label: "Rename pack", onSelect: () => onRenamePack(menu.pack) },
            {
              label: "Remove pack",
              destructive: true,
              onSelect: () => onRemovePack(menu.pack),
            },
          ]}
        />
      )}

      {helpOpen && (
        <Dialog
          title="Finding sticker packs"
          cancelLabel="Close"
          onClose={() => setHelpOpen(false)}
        >
          <p className="dialog-body">
            Paste a pack link above, add a pack ZIP, or pick images to make
            your own pack. Find packs at:
          </p>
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
          <p className="dialog-body">
            Telegram packs have to be converted first — paste the Telegram
            link at z.tools, download the ZIP, then add that ZIP here.
          </p>
        </Dialog>
      )}

      {renameTarget !== null && picked[renameTarget] !== undefined && (
        <RenameStickerDialog
          name={picked[renameTarget].name}
          onClose={() => setRenameTarget(null)}
          onSave={(name) => {
            setPicked((current) =>
              current.map((image, i) =>
                i === renameTarget ? { ...image, name } : image,
              ),
            );
            setRenameTarget(null);
          }}
        />
      )}

      {removeTarget !== null && picked[removeTarget] !== undefined && (
        <Dialog
          title="Remove sticker?"
          body={picked[removeTarget].name}
          confirmLabel="Remove"
          destructive
          onConfirm={() => {
            setPicked((current) =>
              current.filter((_, i) => i !== removeTarget),
            );
            setRemoveTarget(null);
          }}
          onClose={() => setRemoveTarget(null)}
        />
      )}

      {emojiTarget !== null && picked[emojiTarget] !== undefined && (
        <Dialog
          title="Tap an emoji to change it"
          cancelLabel="Close"
          onClose={() => setEmojiTarget(null)}
        >
          <div className="sticker-manage-emoji-grid">
            {STICKER_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                className="emoji-button"
                aria-label={`Use ${emoji}`}
                onClick={() => {
                  setPicked((current) =>
                    current.map((image, i) =>
                      i === emojiTarget ? { ...image, emoji } : image,
                    ),
                  );
                  setEmojiTarget(null);
                }}
              >
                {emoji}
              </button>
            ))}
          </div>
        </Dialog>
      )}
    </Dialog>
  );
}

/** A staged image's thumbnail (object URL from its bytes). */
function PickedThumb({ image }: { image: PickedStickerImage }) {
  const url = useMemo(() => {
    if (image.name.toLowerCase().endsWith(".tgs")) return null;
    return URL.createObjectURL(
      new Blob([image.bytes as BlobPart], {
        type: stickerMimeType(image.name),
      }),
    );
  }, [image]);
  useEffect(() => {
    return () => {
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [url]);
  if (url === null) {
    return <span className="sticker-manage-thumb">{image.emoji}</span>;
  }
  return <img className="sticker-manage-thumb" src={url} alt="" />;
}

/** Rename one staged sticker: name only, extension kept (mobile). */
function RenameStickerDialog({
  name,
  onClose,
  onSave,
}: {
  name: string;
  onClose: () => void;
  onSave: (name: string) => void;
}) {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const [draft, setDraft] = useState(base);
  return (
    <Dialog
      title="Rename sticker"
      confirmLabel="Save"
      confirmDisabled={draft.trim() === ""}
      onConfirm={() => onSave(draft.trim() + ext)}
      onClose={onClose}
    >
      <input
        className="picker-search"
        type="text"
        value={draft}
        autoFocus
        aria-label="Sticker name"
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.currentTarget.value)}
      />
    </Dialog>
  );
}

/** Rename an installed pack (mobile's Rename pack popup). */
function RenamePackDialog({
  pack,
  onClose,
  onSave,
}: {
  pack: StickerPackMeta;
  onClose: () => void;
  onSave: (title: string) => void;
}) {
  const [draft, setDraft] = useState(pack.title);
  return (
    <Dialog
      title="Rename pack"
      confirmLabel="Save"
      confirmDisabled={draft.trim() === ""}
      onConfirm={() => onSave(draft.trim())}
      onClose={onClose}
    >
      <input
        className="picker-search"
        type="text"
        value={draft}
        autoFocus
        aria-label="Pack name"
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.currentTarget.value)}
      />
    </Dialog>
  );
}
