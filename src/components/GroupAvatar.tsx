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
 * of the slot. Both minis carry a ring in the surface colour, drawn on
 * top of the circle — it separates the front mini from the one behind,
 * and giving it to both keeps their tint interiors the same apparent
 * size. Logical insets keep the diagonal correct in right-to-left
 * layouts, like the phone's TopStart / BottomEnd alignment.
 */
export function GroupAvatar({
  members,
  size = 48,
}: {
  members: GroupAvatarMember[];
  size?: number;
}) {
  const mini = Math.round((size * 2) / 3);
  const ring = Math.max(1, Math.round(size / 24));
  const [first, second] = members;
  const miniBox = (placement: CSSProperties): CSSProperties => ({
    position: "absolute",
    width: mini,
    height: mini,
    ...placement,
  });
  // The ring sits on top of the circle (a border on the wrapper would
  // sit underneath the avatar and be hidden) — a separate overlay
  // element, so it covers the photo as well as the tint.
  const ringStyle: CSSProperties = {
    position: "absolute",
    inset: 0,
    borderRadius: "50%",
    border: `${ring}px solid var(--surface)`,
    pointerEvents: "none",
  };
  return (
    <div
      className="group-avatar"
      style={{
        position: "relative",
        width: size,
        height: size,
        flexShrink: 0,
      }}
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
          <div style={ringStyle} />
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
          <div style={ringStyle} />
        </div>
      )}
    </div>
  );
}
