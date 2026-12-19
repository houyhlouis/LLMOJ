/**
 * A number of seconds as hours, minutes and seconds (h:mm:ss, or m:ss below an hour). Ranking order uses whole seconds,
 * so the standings show them: two contestants tied at the same minute show which of them is ahead.
 */
export default function formatElapsed(seconds: number) {
  const total = Math.max(0, Math.round(seconds));
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours ? `${hours}:${pad(minutes)}:${pad(total % 60)}` : `${minutes}:${pad(total % 60)}`;
}
