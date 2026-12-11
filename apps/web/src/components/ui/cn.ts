import clsx, { type ClassValue } from "clsx";

/** Single class-name join helper for the shared component system. */
export function cn(...values: ClassValue[]): string {
  return clsx(values);
}
