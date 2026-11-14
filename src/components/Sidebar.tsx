import type { MessageCategory } from "../lib/categories";
import { CATEGORY_LABELS } from "../lib/categories";
import type { ListView, SortOrder } from "../lib/types";
import {
  AddContactIcon,
  ArchiveIcon,
  CheckmarkIcon,
  MoreVertIcon,
  NewGroupIcon,
  ScheduleIcon,
  SettingsIcon,
} from "./icons";

export interface CategoryTabData {
  /** null is the All row. */
  category: MessageCategory | null;
  unread: number;
}

interface SidebarProps {
  tabs: CategoryTabData[];
  selectedCategory: MessageCategory | null;
  onSelectCategory: (category: MessageCategory | null) => void;
  /** Settings → Conversations: hide the Categories section when off. */
  showCategories: boolean;
  collapsed: boolean;
  onToggleCollapse: () => void;
  listView: ListView;
  onMarkAllRead: () => void;
  onCreateContact: () => void;
  onNewGroup: () => void;
  onOpenScheduled: () => void;
  onOpenArchived: () => void;
  /** Tallies on the Scheduled / Archived rows (shown only when > 0, like
   * the category unread tallies). Optional until App wires them. */
  scheduledCount?: number;
  archivedCount?: number;
  onOpenSettings: () => void;
  sort: SortOrder;
  onSortChange: (sort: SortOrder) => void;
}

/**
 * Left sidebar (round 3): Categories as list rows, Actions, Sort, and
 * Settings pinned at the bottom. The 3-dot button at the top is a DIRECT
 * toggle that collapses the sidebar to a narrow icon rail (and back) —
 * it is not a menu. Both the full panel and the rail are rendered and
 * cross-faded while the container width animates, so the collapse slides
 * instead of snapping.
 *
 * Layout follows the mockups (Relay_Desktop___All_open.png /
 * Relay_Desktop___Left_collapsed.png): 212px open, 72px collapsed,
 * 40px category rows with 10px gaps, 15px side margins.
 */
export function Sidebar({
  tabs,
  selectedCategory,
  onSelectCategory,
  showCategories,
  collapsed,
  onToggleCollapse,
  listView,
  onMarkAllRead,
  onCreateContact,
  onNewGroup,
  onOpenScheduled,
  onOpenArchived,
  scheduledCount,
  archivedCount,
  onOpenSettings,
  sort,
  onSortChange,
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
            const isSelected = tab.category === selectedCategory;
            const label = tab.category === null ? "All" : CATEGORY_LABELS[tab.category];
            return (
              <button
                key={tab.category ?? "all"}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`sidebar-category${isSelected ? " selected" : ""}`}
                onClick={() => {
                  // Tapping the selected row again clears back to All.
                  onSelectCategory(isSelected ? null : tab.category);
                }}
              >
                <span>{label}</span>
                {tab.unread > 0 && (
                  <span className="sidebar-category-unread">{tab.unread}</span>
                )}
              </button>
            );
          })}
          </div>
          )}

        <div className="sidebar-section-title sidebar-section">Actions</div>
        <div className="sidebar-actions">
          <SidebarAction
            icon={<CheckmarkIcon size={20} />}
            label="Mark all read"
            onClick={onMarkAllRead}
          />
          {/* The person+plus mark reads larger than the other actions at
              the same size, so it renders 2px smaller in both states. */}
          <SidebarAction
            icon={<AddContactIcon size={18} />}
            label="Create contact"
            onClick={onCreateContact}
          />
          <SidebarAction
            icon={<NewGroupIcon size={20} />}
            label="New group"
            onClick={onNewGroup}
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
        </div>

        <div className="sidebar-section-title sidebar-section">Sort</div>
        <div className="sidebar-actions">
          <SidebarAction
            icon={sort === "recent" ? <CheckmarkIcon size={20} /> : <span className="sidebar-check-spacer" />}
            label="Most recent first"
            onClick={() => onSortChange("recent")}
          />
          <SidebarAction
            icon={sort === "unread" ? <CheckmarkIcon size={20} /> : <span className="sidebar-check-spacer" />}
            label="Unread first"
            onClick={() => onSortChange("unread")}
          />
        </div>
        </div>

        <div className="sidebar-bottom">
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
          className="icon-button"
          onClick={onToggleCollapse}
          aria-label="Expand sidebar"
          title="Expand sidebar"
        >
          <MoreVertIcon size={22} />
        </button>
        <div className="sidebar-rail-actions">
          <RailButton
            label="Mark all read"
            onClick={onMarkAllRead}
            icon={<CheckmarkIcon size={22} />}
          />
          <RailButton
            label="Create contact"
            onClick={onCreateContact}
            icon={<AddContactIcon size={20} />}
          />
          <RailButton
            label="New group"
            onClick={onNewGroup}
            icon={<NewGroupIcon size={22} />}
          />
          <RailButton
            label="Scheduled"
            onClick={onOpenScheduled}
            active={listView === "scheduled"}
            icon={<ScheduleIcon size={22} />}
          />
          <RailButton
            label="Archived"
            onClick={onOpenArchived}
            active={listView === "archived"}
            icon={<ArchiveIcon size={22} />}
          />
        </div>
        <div className="sidebar-bottom">
          {/* The gear is 22px in the 36px panel row; at 22px in the 32px
              rail button it reads larger, so it renders at 20px here to
              keep the same proportion. */}
          <RailButton
            label="Settings"
            onClick={onOpenSettings}
            icon={<SettingsIcon size={20} />}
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
        <span className="sidebar-category-unread">{count}</span>
      )}
    </button>
  );
}

function RailButton({
  icon,
  label,
  active,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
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
    </button>
  );
}
