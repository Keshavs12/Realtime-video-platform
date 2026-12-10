/**
 * Turns whatever the user typed or pasted (a bare code, "ROOM-AB12", or a full
 * join link like https://host/dashboard/room/ab12cd34) into a clean room code.
 */
export const extractRoomCode = (input: string): string => {
  let value = input.trim();
  const linkMatch = /\/room\/([^/?#\s]+)/i.exec(value);
  if (linkMatch) {
    value = linkMatch[1];
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase();
};
