/** Circular avatar with initials on the brand tint, like the mobile app. */
export function initialsFor(title: string): string {
  const words = title.split(" ").filter((w) => w.length > 0);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

interface AvatarProps {
  title: string;
  size?: number;
}

export function Avatar({ title, size = 48 }: AvatarProps) {
  return (
    <div
      className="avatar"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.36) }}
      aria-hidden="true"
    >
      {initialsFor(title)}
    </div>
  );
}
