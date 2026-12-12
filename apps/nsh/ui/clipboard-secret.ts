import { Clipboard } from "nsh";
import { nativeErrorReason, uiMessage } from "../runtime/messages";

/** Reads a trimmed non-empty secret from the clipboard and notifies on empty or native error. */
export async function readClipboardSecret(
  notify: (message: string) => void,
): Promise<string | undefined> {
  try {
    const text = (await Clipboard.readText()).trim();
    if (text) return text;
    notify(uiMessage("voiceClipboardEmpty"));
    return undefined;
  } catch (error) {
    notify(uiMessage("voiceClipboardReadError", { reason: nativeErrorReason(error) }));
    return undefined;
  }
}
