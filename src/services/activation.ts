import { invoke } from "@tauri-apps/api/core";
import { warn } from "./logs";

export async function reportActivation(): Promise<void> {
  try {
    await invoke("report_activation");
  } catch {
    warn(
      "Anonymous activation report failed; a later successful AI request may retry."
    );
  }
}
