import type { CSSProperties } from "react";
import { Avatar } from "./Avatar";
import type { AvatarSource } from "../lib/types";

/** One member of a group avatar: the label for initials + the photo, when one is cached. */
export interface GroupAvatarMember {
  label: string;
  photo?: AvatarSource | null;
  /** Unknown number — the grey person glyph instead of initials, like the phone's group minis. */
  unknown?: boolean;
}

/**
 * Two overlapping member avatars for a group row, like the phone
 * (RelayGroupAvatar): two circles of two-thirds the slot, the first at
 * the top-start, the second at the bottom-end, overlapping by a third
 * of the slot. The separation between the minis is the backing disc
 * (see the `.group-avatar .avatar::before` rule in theme.css): a
 * canvas-colored circle drawn BEHIND each mini. It blends into the
 * canvas background on the outer edge — no outline — and reads as a
 * clean gap where the front mini overlaps the one behind. (The old
 * overlay `border` ring read as a stroke around the whole avatar,
 * including the outer edge where nothing needs separating, so it was
 * removed.) The disc scales with the slot, like the old ring did
 * (`size / 24`, at least 1px): 2px at the 48px list size, 3px at the
 * 80px detail-pane size — the fixed 2px disc read too thin in the
 * detail pane. Logical insets keep the diagonal correct in
 * right-to-left layouts, like the phone's TopStart / BottomEnd
 * alignment.
 */
export function GroupAvatar({
  members,
  size = 48,
}: {
  members: GroupAvatarMember[];
  size?: number;
}) {
  const mini = Math.round((size * 2) / 3);
  // The backing disc's overhang, matching the old ring's scaling.
  const disc = Math.max(1, Math.round(size / 24));
  const [first, second] = members;
  const miniBox = (placement: CSSProperties): CSSProperties => ({
    position: "absolute",
    width: mini,
    height: mini,
    ...placement,
  });
  return (
    <div
      className="group-avatar"
      style={{
        position: "relative",
        width: size,
        height: size,
        flexShrink: 0,
        "--group-avatar-disc": `${disc}px`,
      } as CSSProperties}
      aria-hidden="true"
    >
      {first !== undefined && (
        <div style={miniBox({ top: 0, insetInlineStart: 0 })}>
          <Avatar
            title={first.label}
            size={mini}
            photoSrc={first.photo?.src ?? null}
            photoPath={first.photo?.path ?? null}
            photoVersion={first.photo?.version ?? null}
            unknown={first.unknown}
          />
        </div>
      )}
      {second !== undefined && (
        <div style={miniBox({ bottom: 0, insetInlineEnd: 0 })}>
          <Avatar
            title={second.label}
            size={mini}
            photoSrc={second.photo?.src ?? null}
            photoPath={second.photo?.path ?? null}
            photoVersion={second.photo?.version ?? null}
            unknown={second.unknown}
          />
        </div>
      )}
    </div>
  );
}
