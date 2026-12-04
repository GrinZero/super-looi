import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Input,
  List,
  ListItem,
  Markdown,
  Row,
  Stack,
  Text,
  Tree,
  type TreeItem,
  read,
  set,
} from "orca";
import type { MobileMemoryEntry } from "../generated/protocol.js";
import {
  bridgeSnapshotAtom,
  loadMemoryDir,
  memoryEntriesAtom,
  memoryExpandedAtom,
  memoryLoadingAtom,
  memorySearchHitsAtom,
  memorySearchQueryAtom,
  openMemoryFile,
  searchMemoryAction,
  selectedMemoryDocAtom,
  selectedMemoryPathAtom,
} from "../panel-state.js";

function buildMemoryTree(dir: string, map: Record<string, readonly MobileMemoryEntry[]>): TreeItem[] {
  const entries = map[dir] ?? [];
  return entries.map((entry) => ({
    key: entry.path,
    label: entry.name,
    icon: entry.kind === "dir" ? "folder" : "file-text",
    ...(entry.kind === "dir"
      ? {
          hasChildren: true,
          children: map[entry.path] ? buildMemoryTree(entry.path, map) : undefined,
        }
      : {}),
  }));
}

export function MemoryTab() {
  const snap = read(bridgeSnapshotAtom);
  const entriesMap = read(memoryEntriesAtom);
  const expanded = read(memoryExpandedAtom);
  const selectedPath = read(selectedMemoryPathAtom);
  const doc = read(selectedMemoryDocAtom);
  const query = read(memorySearchQueryAtom);
  const hits = read(memorySearchHitsAtom);
  const loading = read(memoryLoadingAtom);

  if (snap?.status !== "connected") {
    return (
      <EmptyState
        icon="book"
        title="手机未连接"
        description="连接配对手机后可只读浏览与检索 /home/agent/memory/ 个人记忆。"
      />
    );
  }

  const treeItems = buildMemoryTree(".", entriesMap);

  return (
    <Stack gap="md">
      <Callout tone="accent" title="Memory 适用范围" icon="info">
        <Text size="sm">当前仅作用于非语音前台任务；P0 为只读浏览与搜索，总索引 memory.md 不可删除。</Text>
      </Callout>

      <Row gap="xs" align="center">
        <Input
          label="搜索记忆"
          labelHidden
          type="search"
          placeholder="搜索 memory.md 与分类笔记..."
          value={query}
          onChange={(val) => set(memorySearchQueryAtom, val)}
          onSubmit={(val) => void searchMemoryAction(val)}
        />
        <Button size="sm" variant="outline" icon="search" disabled={loading} onPress={() => searchMemoryAction(query)}>
          搜索
        </Button>
        <Button size="sm" variant="ghost" icon="refresh" disabled={loading} onPress={() => loadMemoryDir(".")}>
          刷新
        </Button>
      </Row>

      {hits ? (
        <Card title={`搜索结果 (${hits.length})`} description={`关键字：${query}`}>
          {hits.length === 0 ? (
            <Text size="sm" muted>未命中任何记忆条目</Text>
          ) : (
            <List label="记忆搜索结果">
              {hits.slice(0, 15).map((hit) => (
                <ListItem
                  key={`${hit.path}:${hit.line}`}
                  title={`${hit.path}:${hit.line}`}
                  description={hit.snippet}
                  icon="file-text"
                  current={selectedPath === hit.path}
                  onPress={() => openMemoryFile(hit.path)}
                />
              ))}
            </List>
          )}
        </Card>
      ) : null}

      <Tree
        label="个人记忆目录"
        items={treeItems}
        expanded={expanded}
        selected={selectedPath ?? undefined}
        maxHeight="sm"
        onToggle={(item) => {
          if (item.expanded) {
            set(memoryExpandedAtom, [...new Set([...expanded, item.key])]);
            if (!entriesMap[item.key]) void loadMemoryDir(item.key);
          } else {
            set(memoryExpandedAtom, expanded.filter((k) => k !== item.key));
          }
        }}
        onSelect={(item) => {
          if (item.key.endsWith(".md")) void openMemoryFile(item.key);
        }}
        onAction={(item) => {
          if (item.key.endsWith(".md")) void openMemoryFile(item.key);
        }}
      />

      {doc ? (
        <Card title={doc.path} description={`${doc.sizeBytes} bytes`}>
          <Stack gap="xs">
            {doc.truncated ? <Badge tone="warning">正文已截断预览</Badge> : null}
            <Markdown content={doc.content || "（空文件）"} />
          </Stack>
        </Card>
      ) : null}
    </Stack>
  );
}
