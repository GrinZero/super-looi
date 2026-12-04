import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type { MailPluginState, MailQuery, MailReaderService } from "../contracts.js";

export async function runExplorerSearch(params: {
  readonly reader: MailReaderService;
  readonly getState: () => MailPluginState;
  readonly patchState: (patch: Partial<MailPluginState>) => MailPluginState;
  readonly defaultAccountId?: string;
  readonly viewMode: "messages" | "threads";
  readonly query: MailQuery;
}): Promise<MailPluginState> {
  const { reader, getState, patchState, viewMode, query } = params;
  patchState({
    explorer: {
      ...getState().explorer,
      viewMode,
      accountId: query.accountId ?? params.defaultAccountId,
      lastQuery: query,
      loading: true,
      error: undefined,
    },
  });
  try {
    if (viewMode === "messages") {
      const page = await reader.searchMessages(query);
      return patchState({
        explorer: {
          viewMode,
          accountId: page.accountId,
          lastQuery: query,
          loading: false,
          messages: page.items,
          threads: [],
          nextPageToken: page.nextPageToken,
        },
      });
    }
    const page = await reader.searchThreads(query);
    return patchState({
      explorer: {
        viewMode,
        accountId: page.accountId,
        lastQuery: query,
        loading: false,
        messages: [],
        threads: page.items,
        nextPageToken: page.nextPageToken,
      },
    });
  } catch (error) {
    return patchState({
      explorer: {
        ...getState().explorer,
        loading: false,
        error: extractPluginFailure(error, "mail.explorer.search"),
      },
    });
  }
}

export async function runExplorerOpenMessage(params: {
  readonly reader: MailReaderService;
  readonly getState: () => MailPluginState;
  readonly patchState: (patch: Partial<MailPluginState>) => MailPluginState;
  readonly messageId: string;
  readonly accountId?: string;
  readonly mailbox?: string;
}): Promise<MailPluginState> {
  const { reader, getState, patchState } = params;
  patchState({ explorer: { ...getState().explorer, loading: true, error: undefined } });
  try {
    const detail = await reader.getMessage(params.messageId, {
      accountId: params.accountId,
      mailbox: params.mailbox,
    });
    return patchState({
      explorer: {
        ...getState().explorer,
        loading: false,
        selectedMessage: detail,
        selectedThread: undefined,
      },
    });
  } catch (error) {
    return patchState({
      explorer: {
        ...getState().explorer,
        loading: false,
        error: extractPluginFailure(error, "mail.explorer.open_message"),
      },
    });
  }
}

export async function runExplorerOpenThread(params: {
  readonly reader: MailReaderService;
  readonly getState: () => MailPluginState;
  readonly patchState: (patch: Partial<MailPluginState>) => MailPluginState;
  readonly threadId: string;
  readonly accountId?: string;
  readonly mailbox?: string;
}): Promise<MailPluginState> {
  const { reader, getState, patchState } = params;
  patchState({ explorer: { ...getState().explorer, loading: true, error: undefined } });
  try {
    const detail = await reader.getThread(params.threadId, {
      accountId: params.accountId,
      mailbox: params.mailbox,
    });
    return patchState({
      explorer: {
        ...getState().explorer,
        loading: false,
        selectedThread: detail,
        selectedMessage: undefined,
      },
    });
  } catch (error) {
    return patchState({
      explorer: {
        ...getState().explorer,
        loading: false,
        error: extractPluginFailure(error, "mail.explorer.open_thread"),
      },
    });
  }
}
