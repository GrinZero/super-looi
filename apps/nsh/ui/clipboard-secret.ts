import { Clipboard } from "nsh";
import { nativeErrorReason, uiMessage } from "../runtime/messages";

export interface ClipboardSecretNotifier {
  notifyWarning: (message: string) => void;
  notifyError: (message: string) => void;
}

/** Reads a trimmed non-empty secret from the clipboard and notifies on empty or native error. */
export async function readClipboardSecret(
  notifier: ClipboardSecretNotifier,
): Promise<string | undefined> {
  try {
    const text = (await Clipboard.readText()).trim();
    if (text) return text;
    notifier.notifyWarning(uiMessage("voiceClipboardEmpty"));
    return undefined;
  } catch (error) {
    notifier.notifyError(uiMessage("voiceClipboardReadError", { reason: nativeErrorReason(error) }));
    return undefined;
  }
}
