import type { MessageCategory } from "../lib/categories";
import { CATEGORY_LABELS } from "../lib/categories";
import type { ListView } from "../lib/types";
import {
  ArchiveIcon,
  CardIcon,
  ChatbubbleIcon,
  ChatbubblesIcon,
  CheckmarkIcon,
  CreateIcon,
  FolderOpenOutlineIcon,
  LockIcon,
  MoreVertIcon,
  NewGroupIcon,
  NoteIcon,
  PersonIcon,
  PhoneIcon,
  PricetagIcon,
  ScheduleIcon,
  SettingsIcon,
  ShieldCheckmarkIcon,
  VolumeMuteIcon,
} from "./icons";
import "./ChatColors.css";

export interface CategoryTabData {
  /** null is the All row. */
  category: MessageCategory | null;
  unread: number;
  /** True when the category's notifications are muted (phone truth). */
  muted: boolean;
  /**
   * Round 67 item 14 — a custom-category tab: the hub's category
   * id, display name, and colour. Present only for custom tabs —
   * their `category` is null, like All, so the id is the
   * discriminator. Custom tabs are never muted (only the built-in
   * mute set syncs).
   */
  customCategoryId?: string;
  label?: string;
  color?: string | null;
}

/** A tally badge caps at 99 — above it the badge reads "99+". */
function formatTally(count: number): string {
  return count > 99 ? "99+" : String(count);
}

interface SidebarProps {
  tabs: CategoryTabData[];
  selectedCategory: MessageCategory | null;
  onSelectCategory: (category: MessageCategory | null) => void;
  /**
   * Round 67 item 14 — the selected custom-category tab + its
   * selector (the custom selection is mutually exclusive with the
   * built-in one: picking either clears the other). Optional
   * until App wires them — no custom tabs render without them.
   */
  selectedCustomCategoryId?: string | null;
  onSelectCustomCategory?: (id: string | null) => void;
  /** Settings → Conversations: hide the Categories section when off. */
  showCategories: boolean;
  collapsed: boolean;
  onToggleCollapse: () => void;
  listView: ListView;
  onMarkAllRead: () => void;
  /**
   * Open the contact picker to start a call (the Call row). Optional
   * until the Call agent wires it in App.tsx — the row renders either
   * way and no-ops until then, so the prop can stay optional without
   * breaking the typecheck mid-round.
   */
  onStartCall?: () => void;
  /** The "Message" row — the prop keeps its old name (minimal churn). */
  onNewMessage: () => void;
  onNewGroup: () => void;
  /** Round 36: the "New note" row, directly under "New group". */
  onNewNote: () => void;
  onOpenScheduled: () => void;
  onOpenArchived: () => void;
  /** The Vault view (notes the hub filed there). Optional until wired. */
  onOpenVault?: () => void;
  /** Tallies on the Scheduled / Archived rows (shown only when > 0, like
   * the category unread tallies). Optional until App wires them. */
  scheduledCount?: number;
  archivedCount?: number;
  vaultCount?: number;
  onOpenSettings: () => void;
}

/**
 * Left sidebar (round 3): Categories as list rows, Actions, and
 * Settings pinned at the bottom. Sorting lives on the conversation
 * list itself (the filter icon on the first date-group header), not
 * here. The 3-dot button at the top is a DIRECT
 * toggle that collapses the sidebar to a narrow icon rail (and back) —
 * it is not a menu. Both the full panel and the rail are rendered and
 * cross-faded while the container width animates, so the collapse slides
 * instead of snapping.
 *
 * Layout follows the mockups (Relay_Desktop___updated.png): 212px open,
 * 72px collapsed, 34px rows with 2px gaps, 15px side margins, grey
 * menu links that go white on hover and sit on a blue pill when active.
 * The rail carries the same categories as icons, with unread tallies.
 *
 * The icons must be IDENTICAL in both states, or the cross-fade shows
 * them changing size and position mid-collapse (seen in the last
 * AppImage build): the rail used 22px icons against the panel's 20px,
 * and its buttons centered at 36px (half the 72px rail) against the
 * panel's 40px icon column. Both states now render 20px icons (the
 * gear and the ⋮ are 22px in both) on the same 40px centre column —
 * see the rail rules in theme.css — so the collapse only hides the
 * labels, and the icons never move.
 */
export function Sidebar({
  tabs,
  selectedCategory,
  onSelectCategory,
  selectedCustomCategoryId = null,
  onSelectCustomCategory = () => {},
  showCategories,
  collapsed,
  onToggleCollapse,
  listView,
  onMarkAllRead,
  onStartCall = () => {},
  onNewMessage,
  onNewGroup,
  onNewNote,
  onOpenScheduled,
  onOpenArchived,
  onOpenVault = () => {},
  scheduledCount,
  archivedCount,
  vaultCount,
  onOpenSettings,
}: SidebarProps) {
  return (
    <nav className="sidebar" aria-label="Sidebar">
      <div
        className={`sidebar-full${collapsed ? " hidden" : ""}`}
        aria-hidden={collapsed}
        inert={collapsed}
      >
        <div className="sidebar-header">
          {/* Keep an empty title span when categories are hidden so the
              collapse button stays put (space-between layout). */}
          <span className="sidebar-section-title">
            {showCategories ? "Categories" : ""}
          </span>
          <button
            type="button"
            className="icon-button"
            onClick={onToggleCollapse}
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
          >
            <MoreVertIcon size={22} />
          </button>
        </div>

        <div className="sidebar-scroll">
          {showCategories && (
            <div className="sidebar-categories" role="tablist" aria-label="Conversation categories">
          {tabs.map((tab) => {
            const isCustom = tab.customCategoryId !== undefined;
            const isSelected = isCustom
              ? tab.customCategoryId === selectedCustomCategoryId
              : tab.category === selectedCategory;
            const label = isCustom
              ? (tab.label ?? tab.customCategoryId ?? "")
              : tab.category === null
                ? "All"
                : CATEGORY_LABELS[tab.category];
            return (
              <button
                key={tab.customCategoryId ?? tab.category ?? "all"}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`sidebar-category${isSelected ? " selected" : ""}`}
                onClick={() => {
                  // Tapping the selected row again clears back to All.
                  if (isCustom) {
                    onSelectCustomCategory(
                      isSelected ? null : (tab.customCategoryId ?? null),
                    );
                  } else {
                    onSelectCategory(isSelected ? null : tab.category);
                  }
                }}
              >
                <span className="sidebar-category-icon">
                  {isCustom ? (
                    <span
                      style={
                        tab.color ? { color: tab.color } : undefined
                      }
                    >
                      <FolderOpenOutlineIcon size={20} />
                    </span>
                  ) : (
                    <CategoryIcon category={tab.category} size={20} />
                  )}
                </span>
                <span className="sidebar-category-label">{label}</span>
                {tab.unread > 0 && (
                  <span className="sidebar-category-unread">
                    {formatTally(tab.unread)}
                  </span>
                )}
                {tab.muted && (
                  <span
                    className="sidebar-category-muted"
                    title="Notifications muted"
                  >
                    <VolumeMuteIcon size={14} />
                  </span>
                )}
              </button>
            );
          })}
          </div>
          )}

        <div className="sidebar-section-title sidebar-section">Actions</div>
        <div className="sidebar-actions">
          <SidebarAction
            icon={<PhoneIcon size={17} />}
            label="Call"
            onClick={onStartCall}
          />
          <SidebarAction
            icon={<CreateIcon size={20} />}
            label="Message"
            onClick={onNewMessage}
          />
          <SidebarAction
            icon={<NewGroupIcon size={20} />}
            label="New group"
            onClick={onNewGroup}
          />
          <SidebarAction
            icon={<NoteIcon size={20} />}
            label="New note"
            onClick={onNewNote}
          />
          <SidebarAction
            icon={<CheckmarkIcon size={20} />}
            label="Mark all read"
            onClick={onMarkAllRead}
          />
          <SidebarAction
            icon={<ScheduleIcon size={20} />}
            label="Scheduled"
            count={scheduledCount}
            active={listView === "scheduled"}
            onClick={onOpenScheduled}
          />
          <SidebarAction
            icon={<ArchiveIcon size={20} />}
            label="Archived"
            count={archivedCount}
            active={listView === "archived"}
            onClick={onOpenArchived}
          />
          <SidebarAction
            icon={<LockIcon size={20} />}
            label="Vault"
            count={vaultCount}
            active={listView === "vault"}
            onClick={onOpenVault}
          />
        </div>
        </div>

        <div className="sidebar-bottom">
          {/* Free-trial card (mockup): above the Settings row, full
              panel only — the collapsed rail carries no card. The
              days-left copy is STATIC for now: no first-link date
              exists anywhere to wire it from (license.rs is a stub
              that always passes, no localStorage key records the
              first link, and the Rust `linked_at` is a hub-side
              per-device field no command exposes). The 43% fill is
              3 of 7 trial days elapsed, matching the "4 days left"
              copy. When licensing lands, this card reads the real
              trial state — and hides entirely for licensed users.
              Upgrade opens Settings until then (no licensing UI
              exists yet): the upgrade flow will live there. */}
          <div className="sidebar-trial">
            <div className="sidebar-trial-header">
              <span>Free trial</span>
              <span>4 days left</span>
            </div>
            <div className="sidebar-trial-bar">
              <div className="sidebar-trial-fill" style={{ width: "43%" }} />
            </div>
            <p className="sidebar-trial-text">
              Bring your messaging, calls, and files together in one
              seamless workflow across all devices.
            </p>
            <button
              type="button"
              className="sidebar-trial-upgrade"
              onClick={onOpenSettings}
            >
              Upgrade now
            </button>
          </div>
          <SidebarAction
            icon={<SettingsIcon size={22} />}
            label="Settings"
            onClick={onOpenSettings}
          />
        </div>
      </div>

      <div
        className={`sidebar-rail${collapsed ? "" : " hidden"}`}
        aria-hidden={!collapsed}
        inert={!collapsed}
      >
        <button
          type="button"
          className="icon-button sidebar-rail-toggle"
          onClick={onToggleCollapse}
          aria-label="Expand sidebar"
          title="Expand sidebar"
        >
          <MoreVertIcon size={22} />
        </button>
        <div
          className={`sidebar-rail-actions${showCategories ? "" : " no-categories"}`}
        >
          {showCategories && (
            <div className="sidebar-rail-categories" role="tablist" aria-label="Conversation categories">
              {tabs.map((tab) => {
                const isCustom = tab.customCategoryId !== undefined;
                const isSelected = isCustom
                  ? tab.customCategoryId === selectedCustomCategoryId
                  : tab.category === selectedCategory;
                const label = isCustom
                  ? (tab.label ?? tab.customCategoryId ?? "")
                  : tab.category === null
                    ? "All"
                    : CATEGORY_LABELS[tab.category];
                return (
                  <RailButton
                    key={tab.customCategoryId ?? tab.category ?? "all"}
                    label={label}
                    onClick={() => {
                      // Same toggle as the full rows: tapping the
                      // selected category again clears back to All.
                      if (isCustom) {
                        onSelectCustomCategory(
                          isSelected ? null : (tab.customCategoryId ?? null),
                        );
                      } else {
                        onSelectCategory(isSelected ? null : tab.category);
                      }
                    }}
                    active={isSelected}
                    badge={tab.unread}
                    icon={
                      isCustom ? (
                        <span
                          style={
                            tab.color ? { color: tab.color } : undefined
                          }
                        >
                          <FolderOpenOutlineIcon size={20} />
                        </span>
                      ) : (
                        <CategoryIcon category={tab.category} size={20} />
                      )
                    }
                  />
                );
              })}
            </div>
          )}
          <RailButton
            label="Call"
            onClick={onStartCall}
            icon={<PhoneIcon size={17} />}
          />
          <RailButton
            label="Message"
            onClick={onNewMessage}
            icon={<CreateIcon size={20} />}
          />
          <RailButton
            label="New group"
            onClick={onNewGroup}
            icon={<NewGroupIcon size={20} />}
          />
          <RailButton
            label="New note"
            onClick={onNewNote}
            icon={<NoteIcon size={20} />}
          />
          <RailButton
            label="Mark all read"
            onClick={onMarkAllRead}
            icon={<CheckmarkIcon size={20} />}
          />
          <RailButton
            label="Scheduled"
            onClick={onOpenScheduled}
            active={listView === "scheduled"}
            icon={<ScheduleIcon size={20} />}
            badge={scheduledCount}
          />
          <RailButton
            label="Archived"
            onClick={onOpenArchived}
            active={listView === "archived"}
            icon={<ArchiveIcon size={20} />}
          />
          <RailButton
            label="Vault"
            onClick={onOpenVault}
            active={listView === "vault"}
            icon={<LockIcon size={20} />}
            badge={vaultCount}
          />
        </div>
        <div className="sidebar-bottom">
          {/* The gear is 22px in the full panel's 34px row, and the
              rail button is 34px too now, so it renders at 22px here
              — same size, same centre, no shift on collapse. */}
          <RailButton
            label="Settings"
            onClick={onOpenSettings}
            icon={<SettingsIcon size={22} />}
          />
        </div>
      </div>
    </nav>
  );
}

function SidebarAction({
  icon,
  label,
  count,
  active,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  /** Right-aligned tally, shown only when > 0 (same style as the
   * category unread tallies). */
  count?: number;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`sidebar-action${active ? " active" : ""}`}
      onClick={onClick}
    >
      <span className="sidebar-action-icon">{icon}</span>
      <span className="sidebar-action-label">{label}</span>
      {count !== undefined && count > 0 && (
        <span className="sidebar-category-unread">{formatTally(count)}</span>
      )}
    </button>
  );
}

function RailButton({
  icon,
  label,
  active,
  badge,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  /** Unread tally circle at the icon's top-right corner, shown only
   * when above zero (rail categories). Capped at 99+ so the circle
   * stays small. */
  badge?: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`sidebar-rail-button${active ? " active" : ""}`}
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      {icon}
      {badge !== undefined && badge > 0 && (
        <span className="sidebar-rail-badge">{formatTally(badge)}</span>
      )}
    </button>
  );
}

/** The icon for a category row (full panel and rail): All uses the
 * chatbubbles mark; the rest are Kristin's new outline icons. */
function CategoryIcon({
  category,
  size,
}: {
  category: MessageCategory | null;
  size: number;
}) {
  switch (category) {
    case null:
      return <ChatbubblesIcon size={size} />;
    case "personal":
      return <PersonIcon size={size} />;
    case "otp":
      return <ShieldCheckmarkIcon size={size} />;
    case "promotional":
      return <PricetagIcon size={size} />;
    case "transactions":
      return <CardIcon size={size} />;
    case "other":
      return <ChatbubbleIcon size={size} />;
  }
}
