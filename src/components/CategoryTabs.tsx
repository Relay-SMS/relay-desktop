import type { MessageCategory } from "../lib/categories";
import { CATEGORY_LABELS } from "../lib/categories";

export interface CategoryTabData {
  /** null is the All tab. */
  category: MessageCategory | null;
  unread: number;
}

interface CategoryTabsProps {
  tabs: CategoryTabData[];
  selected: MessageCategory | null;
  onSelect: (category: MessageCategory | null) => void;
}

/**
 * Category tab row above the conversation list, mirroring the mobile app:
 * one fully rounded pill per visible category (plus All), horizontally
 * scrollable. Selected = brand blue, unselected = grey. The unread tally
 * shows only when it is > 0. Tapping the selected pill again clears the
 * filter back to All. Tabs for empty categories never reach this row —
 * the caller only passes categories with at least one conversation
 * (All always shows).
 */
export function CategoryTabs({ tabs, selected, onSelect }: CategoryTabsProps) {
  return (
    <div className="category-tabs" role="tablist" aria-label="Conversation categories">
      {tabs.map((tab) => {
        const isSelected = tab.category === selected;
        const label = tab.category === null ? "All" : CATEGORY_LABELS[tab.category];
        return (
          <button
            key={tab.category ?? "all"}
            type="button"
            role="tab"
            aria-selected={isSelected}
            className={`category-pill${isSelected ? " selected" : ""}`}
            onClick={() => onSelect(isSelected ? null : tab.category)}
          >
            <span>{label}</span>
            {tab.unread > 0 && <span className="category-pill-unread">{tab.unread}</span>}
          </button>
        );
      })}
    </div>
  );
}
