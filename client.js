/**
 * Client half: the Settings section and the sidebar panel.
 *
 * One authorization card owns one source, its token, and the sessions that
 * token may reach. The page talks to the host over same-origin admin routes,
 * which the webServer protects with the browser's DSH authentication.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-gateway',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const zh = {
      nav: 'DSH 会话网关',
      title: 'DSH 会话网关',
      subtitle: '让外部 Agent 能与 DSH 里已有的会话沟通，可以配置授权方、可连接会话、操作类型。',
      refresh: '刷新',
      service: '服务',
      origin: '地址',
      stateDir: '状态目录',
      version: '版本',
      authorization: '授权管理',
      authorizationHint: '每张卡片就是一把 token：先建来源，再授权会话。',
      newAuthorization: '新建授权',
      newAuthorizationHint: '创建后生成 token，只显示一次。接着在卡片里添加会话。',
      sourceName: '来源名称',
      sourcePlaceholder: '来源名称，例如 Codex 桌面',
      originLabel: '描述',
      originPlaceholder: '可选，用来区分这个来源',
      ttl: '有效期（小时）',
      ttlPlaceholder: '留空永久',
      scopes: '权限范围',
      scopeRead: '读取会话',
      scopeSend: '派发输入',
      scopeTasks: '读取任务',
      scopeApprove: '审批决定',
      createToken: '创建并生成 token',
      cancel: '取消',
      rotate: '轮换 token',
      revoke: '撤销 token',
      delete: '删除',
      active: '有效',
      revoked: '已撤销',
      expired: '已过期',
      noToken: '无 token',
      neverExpires: '永久',
      tokenFreshTitle: '新 token，只显示一次',
      tokenFreshHint: '现在复制保存。关闭后无法再看到原文。',
      hide: '隐藏',
      tokenFileLabel: '配置文件',
      noTokenFile: '未生成配置文件',
      tokenFileMissing: '文件不存在，轮换 token 可重建',
      tokenFileHint: '内容为 export DSH_GATEWAY_TOKEN=…，位于 ~/.dsh/session-gateway/tokens/。',
      grants: '授权会话',
      addSession: '添加会话',
      closePicker: '收起',
      pickerSearchPlaceholder: '搜索会话名称或 sessionId',
      pickerLoading: '正在读取会话…',
      pickerEmpty: '没有匹配的会话',
      ungrouped: '未分组',
      defaultWorkspace: '默认工作区',
      unnamed: '未命名会话',
      noGrants: '这张卡片还没有授权会话',
      remove: '移除',
      steer: '允许中途插话',
      steerHint: '默认在本来源的任务运行时插话，空闲时排队。也可指定独立排队。',
      approval: '审批',
      delegated: '委托',
      human: '人审',
      maxPending: '同源在途上限',
      httpAccess: 'HTTP 调用',
      httpHint: '外部 Agent 可以直接用 HTTP，token 放在 Authorization 头里。',
      mcpAccess: 'MCP 配置',
      mcpHint: '在支持 MCP 的客户端里加一个 stdio server。',
      mcpSteps: '1. 在「授权管理」里新建卡片，复制生成的 token。\n2. 把下面配置里的 <token> 换成它。\n3. 重启客户端，先调 gateway_sessions 验证通路。',
      serviceInfo: '服务信息',
      hideServiceInfo: '收起信息',
      mcpNote: '当前可用：gateway_me、gateway_sessions、gateway_send、gateway_task。派发后拿 taskId 查结果，或 wait=true 等一轮。客户端找不到 node 时，把 command 换成绝对路径。',
      skillTitle: 'Agent 技能',
      skillInstalled: '已安装',
      skillNotInstalled: '未安装',
      skillUpdateAvailable: '有新版本',
      skillInstall: '安装技能',
      skillUpdateButton: '更新技能',
      skillReinstall: '重新安装',
      skillHint: '装到 ~/.agents/skills 通用目录，供其他 Agent 应用发现和使用。',
      connections: '连接记录',
      expand: '展开',
      collapse: '收起',
      prev: '上一页',
      next: '下一页',
      refreshRecords: '刷新记录',
      connectionsHint: '按授权卡片分组，每页 5 条。',
      connectionsCollapsed: '默认收起。展开后按授权卡片分组、分页显示。',
      connectionsLoading: '正在读取连接记录…',
      ownerActions: '控制台操作',
      time: '时间',
      sourceNameShort: '来源',
      request: '请求',
      status: '状态',
      remote: '来源 IP',
      latency: '耗时',
      empty: '暂无数据',
      emptyAuth: '还没有授权卡片。点「新建授权」开始。',
      errorPrefix: '操作失败：',
      authHint: '如果显示 401，请从 DSH 桌面窗口打开设置页。',
      confirmRotate: '轮换这个来源的 token？旧 token 会立刻失效。',
      confirmRevoke: '撤销这个来源的 token？外部客户端会立刻断开。',
      confirmDelete: '删除这张授权卡片？它的 token 和会话授权都会立刻失效。',
      copy: '复制',
      copied: '已复制',
      copyTokenFile: '复制配置文件名',
      close: '关闭',
      live: '已激活',
      offline: '未激活',
      liveHint: '会话当前是否已在 DSH 中激活；未激活的会话派发时可能失败。',
      cards: '张卡片',
      grantsCount: '条授权',
    }

    const en = {
      nav: 'DSH Session Gateway',
      title: 'DSH Session Gateway',
      subtitle: 'Let external agents communicate with your existing DSH sessions; configure authorized parties, reachable sessions, and allowed operations.',
      refresh: 'Refresh',
      service: 'Service',
      origin: 'Address',
      stateDir: 'State directory',
      version: 'Version',
      authorization: 'Authorization',
      authorizationHint: 'One card is one token: create the source, then authorize sessions.',
      newAuthorization: 'New authorization',
      newAuthorizationHint: 'Creating a card issues a token, shown once. Add sessions inside the card next.',
      sourceName: 'Source name',
      sourcePlaceholder: 'Source name, e.g. Codex Desktop',
      originLabel: 'Description',
      originPlaceholder: 'Optional, to tell this source apart',
      ttl: 'TTL (hours)',
      ttlPlaceholder: 'Blank means never',
      scopes: 'Scopes',
      scopeRead: 'Read sessions',
      scopeSend: 'Dispatch input',
      scopeTasks: 'Read tasks',
      scopeApprove: 'Approval decisions',
      createToken: 'Create and issue token',
      cancel: 'Cancel',
      rotate: 'Rotate token',
      revoke: 'Revoke token',
      delete: 'Delete',
      active: 'Active',
      revoked: 'Revoked',
      expired: 'Expired',
      noToken: 'No token',
      neverExpires: 'Never',
      tokenFreshTitle: 'New token, shown once',
      tokenFreshHint: 'Copy it now. The raw value cannot be seen again.',
      hide: 'Hide',
      tokenFileLabel: 'Config file',
      noTokenFile: 'No config file',
      tokenFileMissing: 'File is missing; rotate the token to rebuild it',
      tokenFileHint: 'Contains export DSH_GATEWAY_TOKEN=…; it lives under ~/.dsh/session-gateway/tokens/.',
      grants: 'Authorized sessions',
      addSession: 'Add session',
      closePicker: 'Close',
      pickerSearchPlaceholder: 'Search session name or sessionId',
      pickerLoading: 'Reading sessions…',
      pickerEmpty: 'No matching session',
      ungrouped: 'Ungrouped',
      defaultWorkspace: 'Default workspace',
      unnamed: 'Untitled session',
      noGrants: 'No session authorized on this card yet',
      remove: 'Remove',
      steer: 'Allow mid-turn input',
      steerHint: 'By default, add input to this source’s running task or queue it when idle. Explicit queue is always available.',
      approval: 'Approval',
      delegated: 'Delegated',
      human: 'Human',
      maxPending: 'Pending per source',
      httpAccess: 'HTTP',
      httpHint: 'An external agent can call the API directly; put the token in the Authorization header.',
      mcpAccess: 'MCP',
      mcpHint: 'Add a stdio server to any MCP-capable client.',
      mcpSteps: '1. Create a card under Authorization and copy its token.\n2. Replace <token> in the config below.\n3. Restart the client and call gateway_sessions first.',
      serviceInfo: '服务信息',
      hideServiceInfo: '收起信息',
      mcpNote: 'Available now: gateway_me, gateway_sessions, gateway_send, gateway_task. Send returns a task id; poll it or wait=true for the turn. If the client cannot find node, use an absolute path for command.',
      skillTitle: 'Agent skill',
      skillInstalled: 'Installed',
      skillNotInstalled: 'Not installed',
      skillUpdateAvailable: 'Update available',
      skillInstall: 'Install skill',
      skillUpdateButton: 'Update skill',
      skillReinstall: 'Reinstall',
      skillHint: 'Installs under ~/.agents/skills for other agent apps to discover and use.',
      connections: 'Connection records',
      expand: 'Expand',
      collapse: 'Collapse',
      prev: 'Previous',
      next: 'Next',
      refreshRecords: 'Refresh records',
      connectionsHint: 'Grouped by authorization card, 5 rows per page.',
      connectionsCollapsed: 'Collapsed by default. Expand to see records grouped by card and paginated.',
      connectionsLoading: 'Reading connection records…',
      ownerActions: 'Console actions',
      time: 'Time',
      sourceNameShort: 'Source',
      request: 'Request',
      status: 'Status',
      remote: 'Remote',
      latency: 'Latency',
      empty: 'No data',
      emptyAuth: 'No authorization card yet. Start with "New authorization".',
      errorPrefix: 'Failed: ',
      authHint: 'On 401, open this page from the DSH desktop window.',
      confirmRotate: 'Rotate this source token? The old token stops working immediately.',
      confirmRevoke: 'Revoke this source token? External clients lose access immediately.',
      confirmDelete: 'Delete this authorization card? Its token and session grants stop working immediately.',
      copy: 'Copy',
      copied: 'Copied',
      copyTokenFile: 'Copy config file name',
      close: 'Close',
      live: 'Active',
      offline: 'Inactive',
      liveHint: 'Whether DSH currently has this session activated; dispatching to an inactive session may fail.',
      cards: 'cards',
      grantsCount: 'grants',
    }

    const CSS = `      .dsg-page {
        --dsg-line: var(--dsw-alias-border-l1);
        --dsg-line-strong: var(--dsw-alias-border-l2);
        --dsg-surface: var(--dsw-alias-bg-layer-1);
        --dsg-surface-2: var(--dsw-alias-bg-layer-2);
        --dsg-text-dim: var(--dsw-alias-label-secondary);
        --dsg-accent: var(--dsw-alias-brand-primary);
        --dsg-danger: var(--dsw-alias-state-error-primary);
        --dsg-success: var(--dsw-alias-state-success-primary);
        --dsg-warn: var(--dsw-alias-state-warn-primary);
        color: var(--dsw-alias-label-primary);
        display: flex;
        flex-direction: column;
        gap: 20px;
        max-width: 1060px;
        padding: 8px 0 44px;
        font-size: 13px;
        line-height: 1.55;
      }
      .dsg-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 18px; flex-wrap: wrap; }
      .dsg-brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
      .dsg-brand-mark {
        width: 38px; height: 38px; flex: 0 0 auto; border-radius: 11px;
        display: flex; align-items: center; justify-content: center;
        color: var(--dsg-accent);
        background: color-mix(in srgb, var(--dsg-accent) 12%, var(--dsg-surface));
        border: 1px solid color-mix(in srgb, var(--dsg-accent) 22%, var(--dsg-line));
      }
      .dsg-title { font-size: 20px; font-weight: 650; letter-spacing: -0.02em; }
      .dsg-sub { margin-top: 2px; font-size: 12.5px; color: var(--dsg-text-dim); }
      .dsg-head-actions { display: flex; align-items: center; gap: 8px; }
      .dsg-version {
        font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        color: var(--dsg-text-dim); border: 1px solid var(--dsg-line); border-radius: 999px;
        padding: 3px 9px; background: var(--dsg-surface-2);
      }
      .dsg-section {
        border: 1px solid var(--dsg-line); border-radius: 16px; background: var(--dsg-surface);
        padding: 20px; display: flex; flex-direction: column; gap: 16px;
        box-shadow: 0 1px 2px color-mix(in srgb, #000 4%, transparent);
      }
      .dsg-section-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
      .dsg-h3 { margin: 0; font-size: 14px; font-weight: 650; letter-spacing: 0.005em; display: flex; align-items: center; gap: 9px; }
      .dsg-h3::before { content: ''; width: 3px; height: 13px; border-radius: 2px; background: var(--dsg-accent); display: inline-block; }
      .dsg-hint { font-size: 12px; line-height: 1.6; color: var(--dsg-text-dim); }
      .dsg-service { display: grid; grid-template-columns: minmax(0, 1.45fr) minmax(280px, 1fr); gap: 14px; align-items: stretch; }
      .dsg-strip { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; align-content: start; }
      .dsg-stat {
        display: flex; flex-direction: column; gap: 3px; min-width: 0;
        padding: 10px 12px; border: 1px solid var(--dsg-line); border-radius: 10px;
        background: var(--dsg-surface-2);
      }
      .dsg-stat-label { font-size: 11px; color: var(--dsg-text-dim); }
      .dsg-stat-value { font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dsg-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .dsg-btn {
        display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        border: 1px solid var(--dsg-line); background: var(--dsg-surface-2); color: var(--dsw-alias-label-primary);
        border-radius: 9px; padding: 7px 12px; font: inherit; font-size: 12.5px;
        cursor: pointer; white-space: nowrap;
        transition: background .15s, border-color .15s, color .15s, opacity .15s;
      }
      .dsg-btn:hover { border-color: var(--dsg-line-strong); background: color-mix(in srgb, var(--dsg-accent) 7%, var(--dsg-surface-2)); }
      .dsg-btn:focus-visible { outline: 2px solid color-mix(in srgb, var(--dsg-accent) 55%, transparent); outline-offset: 1px; }
      .dsg-btn:disabled { opacity: .4; cursor: not-allowed; }
      .dsg-btn-sm { padding: 4px 9px; font-size: 12px; border-radius: 8px; }
      .dsg-btn-primary { background: var(--dsg-accent); border-color: var(--dsg-accent); color: var(--dsw-alias-bg-base); }
      .dsg-btn-primary:hover { background: var(--dsg-accent); border-color: color-mix(in srgb, var(--dsg-accent) 80%, var(--dsw-alias-label-primary)); filter: brightness(.96); }
      .dsg-btn-danger { color: var(--dsg-danger); border-color: color-mix(in srgb, var(--dsg-danger) 35%, var(--dsg-line)); }
      .dsg-btn-danger:hover { background: color-mix(in srgb, var(--dsg-danger) 9%, var(--dsg-surface-2)); border-color: color-mix(in srgb, var(--dsg-danger) 55%, var(--dsg-line)); }
      .dsg-link { border: 0; background: transparent; color: inherit; font: inherit; font-size: 12px; padding: 2px 4px; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; text-decoration-color: var(--dsg-line-strong); }
      .dsg-link:hover { text-decoration-color: currentColor; }
      .dsg-link:disabled { opacity: .35; cursor: not-allowed; text-decoration: none; }
      .dsg-link-danger { color: var(--dsg-danger); }
      .dsg-input {
        width: 100%; box-sizing: border-box; background: var(--dsg-surface-2); color: inherit;
        border: 1px solid var(--dsg-line); border-radius: 9px; padding: 7px 10px;
        font: inherit; font-size: 13px; transition: border-color .15s, box-shadow .15s;
      }
      .dsg-input:focus { outline: none; border-color: var(--dsg-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsg-accent) 15%, transparent); }
      .dsg-input::placeholder { color: var(--dsg-text-dim); }
      select.dsg-input { padding-right: 6px; }
      .dsg-badge {
        display: inline-flex; align-items: center; font-size: 11px; line-height: 1.4;
        padding: 1px 7px; border-radius: 999px; border: 1px solid var(--dsg-line);
        color: var(--dsg-text-dim); background: var(--dsg-surface-2); white-space: nowrap;
      }
      .dsg-badge-ok { color: var(--dsg-success); border-color: color-mix(in srgb, var(--dsg-success) 35%, var(--dsg-line)); background: color-mix(in srgb, var(--dsg-success) 8%, var(--dsg-surface-2)); }
      .dsg-badge-warn { color: var(--dsg-warn); border-color: color-mix(in srgb, var(--dsg-warn) 38%, var(--dsg-line)); background: color-mix(in srgb, var(--dsg-warn) 8%, var(--dsg-surface-2)); }
      .dsg-service-card { padding: 14px 16px; gap: 10px; }
      .dsg-service-bar { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
      .dsg-skill-compact { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
      .dsg-skill-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12.5px; }
      .dsg-skill-label { font-weight: 650; }
      .dsg-skill-name { color: var(--dsg-text-dim); font-size: 12px; }
      .dsg-service-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
      .dsg-info-grid { display: grid; grid-template-columns: minmax(0, 1.2fr) 100px minmax(0, 1.6fr) 140px; gap: 10px 18px; padding-top: 10px; border-top: 1px solid var(--dsg-line); }
      .dsg-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .dsg-info > span { font-size: 11px; color: var(--dsg-text-dim); }
      .dsg-info-row { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 11.5px; }
      .dsg-info-row code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dsg-skill {
        display: flex; flex-direction: column; justify-content: space-between; gap: 12px;
        border: 1px solid var(--dsg-line); border-radius: 12px; padding: 14px;
        background: var(--dsg-surface-2);
      }
      .dsg-skill-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; font-weight: 600; }
      .dsg-skill .dsg-btn { align-self: flex-start; }
      .dsg-access { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
      .dsg-panel {
        border: 1px solid var(--dsg-line); border-radius: 12px; padding: 14px;
        display: flex; flex-direction: column; gap: 9px; background: var(--dsg-surface-2);
      }
      .dsg-pre {
        margin: 0; padding: 11px 13px; border-radius: 9px; background: var(--dsg-surface);
        border: 1px solid var(--dsg-line);
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
        line-height: 1.55; overflow-x: auto; white-space: pre;
      }
      .dsg-steps { margin: 0; padding-left: 18px; font-size: 12px; line-height: 1.75; color: var(--dsg-text-dim); }
      .dsg-card {
        border: 1px solid var(--dsg-line); border-radius: 14px; padding: 16px;
        display: flex; flex-direction: column; gap: 14px;
        background: var(--dsg-surface-2);
        transition: border-color .15s, box-shadow .15s;
      }
      .dsg-card:hover { border-color: var(--dsg-line-strong); box-shadow: 0 2px 8px color-mix(in srgb, #000 5%, transparent); }
      .dsg-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      .dsg-card-inline { flex: 1 1 360px; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
      .dsg-card-inline-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0; }
      .dsg-file-chip { border: 1px solid var(--dsg-line); background: transparent; color: var(--dsg-text-dim); font: inherit; font-size: 11px; line-height: 1.6; padding: 0 8px; border-radius: 999px; cursor: pointer; white-space: nowrap; }
      .dsg-file-chip:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsg-line-strong); background: var(--dsg-surface); }
      .dsg-file-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; }
      .dsg-auth-section { gap: 8px; padding-top: 16px; }
      .dsg-grant.dsg-grant-first { border-top: 0; padding-top: 2px; }
      .dsg-card-identity { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
      .dsg-avatar {
        width: 34px; height: 34px; flex: 0 0 auto; border-radius: 10px;
        display: flex; align-items: center; justify-content: center;
        font-size: 14px; font-weight: 650; color: var(--dsg-accent);
        background: color-mix(in srgb, var(--dsg-accent) 12%, var(--dsg-surface));
        border: 1px solid color-mix(in srgb, var(--dsg-accent) 22%, var(--dsg-line));
      }
      .dsg-card-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 14px; font-weight: 650; }
      .dsg-meta { margin-top: 4px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11.5px; color: var(--dsg-text-dim); }
      .dsg-card-actions { display: flex; gap: 6px; flex-wrap: wrap; }
      .dsg-token-fresh {
        border: 1px solid color-mix(in srgb, var(--dsg-accent) 34%, var(--dsg-line));
        border-radius: 11px; padding: 12px; display: flex; flex-direction: column; gap: 8px;
        background: color-mix(in srgb, var(--dsg-accent) 6%, var(--dsg-surface));
      }
      .dsg-token-fresh-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
      .dsg-token-fresh-title { font-size: 12.5px; font-weight: 650; color: var(--dsg-accent); }
      .dsg-token-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .dsg-token-value {
        flex: 1 1 260px; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11.5px; word-break: break-all; padding: 8px 10px; border-radius: 8px;
        background: var(--dsg-surface); border: 1px solid var(--dsg-line);
      }
      .dsg-file-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; }
      .dsg-token-strip { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11.5px; color: var(--dsg-text-dim); }
      .dsg-token-strip code { color: var(--dsg-text-primary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .dsg-sep { opacity: .4; }
      .dsg-id-chip { border: 1px solid var(--dsg-line); background: var(--dsg-surface); color: var(--dsg-text-dim); font-size: 10px; line-height: 1.5; padding: 0 6px; border-radius: 6px; cursor: pointer; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .dsg-id-chip { position: relative; display: inline-flex; align-items: center; }
      .dsg-id-chip:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsg-line-strong); }
      .dsg-id-tooltip {
        position: absolute; bottom: calc(100% + 6px); left: 50%; transform: translateX(-50%);
        z-index: 20; padding: 4px 8px; border-radius: 6px; white-space: nowrap;
        background: var(--dsg-surface-2); border: 1px solid var(--dsg-line);
        color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11px; box-shadow: 0 4px 14px color-mix(in srgb, #000 18%, transparent);
        opacity: 0; pointer-events: none; transition: opacity .12s;
      }
      .dsg-id-chip:hover .dsg-id-tooltip, .dsg-id-chip:focus-visible .dsg-id-tooltip { opacity: 1; }
      .dsg-index { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10.5px; color: var(--dsg-text-dim); min-width: 16px; text-align: right; font-variant-numeric: tabular-nums; }
      .dsg-file-block { display: flex; flex-direction: column; gap: 6px; }
      .dsg-file-toggle-btn { align-self: flex-start; }
      .dsg-file-detail { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border: 1px solid var(--dsg-line); border-radius: 8px; background: var(--dsg-surface); }
      .dsg-file-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; text-decoration-color: var(--dsg-line-strong); word-break: break-all; }
      .dsg-token-meta { display: flex; flex-direction: column; gap: 6px; }
      .dsg-grants { border-top: 1px solid var(--dsg-line); padding-top: 13px; display: flex; flex-direction: column; gap: 9px; }
      .dsg-grants-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
      .dsg-grants-title { font-size: 13px; font-weight: 650; display: flex; align-items: center; gap: 8px; }
      .dsg-grants-title::before { content: ''; width: 3px; height: 12px; border-radius: 2px; background: var(--dsg-accent); display: inline-block; }
      .dsg-count { font-size: 11px; color: var(--dsg-text-dim); border: 1px solid var(--dsg-line); border-radius: 999px; padding: 0 7px; background: var(--dsg-surface); }
      .dsg-picker { border: 1px solid var(--dsg-line); border-radius: 11px; padding: 10px; display: flex; flex-direction: column; gap: 8px; background: var(--dsg-surface); }
      .dsg-tabs { display: flex; gap: 2px; overflow-x: auto; border-bottom: 1px solid var(--dsg-line); padding-bottom: 0; }
      .dsg-tab { border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--dsg-text-dim); font: inherit; font-size: 12px; padding: 6px 10px; cursor: pointer; white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; }
      .dsg-tab:hover { color: var(--dsw-alias-label-primary); }
      .dsg-tab-active { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsg-accent); font-weight: 600; }
      .dsg-tab-count { font-size: 10.5px; color: var(--dsg-text-dim); border: 1px solid var(--dsg-line); border-radius: 999px; padding: 0 6px; }
      .dsg-picker-list { display: flex; flex-direction: column; gap: 0; }
      .dsg-pager { display: flex; align-items: center; justify-content: flex-end; gap: 6px; padding-top: 6px; }
      .dsg-group { display: flex; flex-direction: column; gap: 2px; }
      .dsg-group-title { display: flex; align-items: baseline; gap: 6px; padding: 6px 2px 3px; font-size: 11px; font-weight: 650; color: var(--dsg-text-dim); }
      .dsg-pick-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 2px; border-top: 1px solid var(--dsg-line); }
      .dsg-pick-main { min-width: 0; flex: 1 1 auto; }
      .dsg-pick-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; }
      .dsg-pick-id { display: none; }
      .dsg-grant { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 10px 0; border-top: 1px solid var(--dsg-line); flex-wrap: wrap; }
      .dsg-grant-main { min-width: 0; flex: 1 1 240px; }
      .dsg-grant-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; font-weight: 600; }
      .dsg-grant-id { display: none; }
      .dsg-grant-controls { display: flex; align-items: center; gap: 8px 16px; flex-wrap: wrap; font-size: 12px; }
      .dsg-check { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; white-space: nowrap; flex: 0 0 auto; }
      .dsg-check input { accent-color: var(--dsg-accent); }
      .dsg-select-wrap { display: inline-flex; align-items: center; gap: 5px; color: var(--dsg-text-dim); white-space: nowrap; flex: 0 0 auto; }
      .dsg-select-wrap select { padding: 3px 6px; font-size: 12px; border-radius: 7px; min-width: 84px; }
      .dsg-number { display: inline-flex; align-items: center; gap: 5px; color: var(--dsg-text-dim); white-space: nowrap; flex: 0 0 auto; }
      .dsg-number input { width: 60px; padding: 3px 6px; font-size: 12px; border-radius: 7px; }
      .dsg-draft {
        border: 1px dashed color-mix(in srgb, var(--dsg-accent) 42%, var(--dsg-line));
        border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 13px;
        background: color-mix(in srgb, var(--dsg-accent) 4%, var(--dsg-surface));
      }
      .dsg-draft-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
      .dsg-draft-title { font-size: 13px; font-weight: 650; }
      .dsg-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
      .dsg-field { display: flex; flex-direction: column; gap: 4px; }
      .dsg-field > span { font-size: 11px; color: var(--dsg-text-dim); }
      .dsg-scopes { display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px; }
      .dsg-scope { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; white-space: nowrap; }
      .dsg-scope input { accent-color: var(--dsg-accent); }
      .dsg-empty { border: 1px dashed var(--dsg-line); border-radius: 11px; padding: 20px; text-align: center; font-size: 12.5px; color: var(--dsg-text-dim); background: var(--dsg-surface-2); }
      .dsg-table { width: 100%; border-collapse: collapse; font-size: 12px; }
      .dsg-table th { text-align: left; padding: 6px 10px; font-weight: 500; font-size: 11px; color: var(--dsg-text-dim); white-space: nowrap; }
      .dsg-table td { padding: 6px 10px; }
      .dsg-table tbody tr { border-top: 1px solid var(--dsg-line); }
      .dsg-table tbody tr:hover { background: color-mix(in srgb, var(--dsg-accent) 4%, transparent); }
      .dsg-conn { display: flex; flex-direction: column; gap: 12px; }
      .dsg-conn-group { border: 1px solid var(--dsg-line); border-radius: 12px; overflow: hidden; }
      .dsg-conn-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 12px; background: var(--dsg-surface-2); flex-wrap: wrap; }
      .dsg-conn-title { display: flex; align-items: center; gap: 8px; font-size: 12.5px; font-weight: 600; }
      .dsg-conn-page { display: flex; align-items: center; gap: 6px; }
      .dsg-conn-page .dsg-link:disabled { opacity: .35; cursor: not-allowed; text-decoration: none; }
      .dsg-conn-group .dsg-table { font-size: 11.5px; }
      .dsg-conn-group .dsg-table th { padding: 4px 11px; }
      .dsg-conn-group .dsg-table td { padding: 4px 11px; }
      
      .dsg-error {
        border: 1px solid color-mix(in srgb, var(--dsg-danger) 40%, var(--dsg-line));
        border-radius: 11px; padding: 9px 12px; color: var(--dsg-danger); font-size: 12.5px;
        background: color-mix(in srgb, var(--dsg-danger) 7%, var(--dsg-surface));
      }
      @media (max-width: 900px) {
        .dsg-card-inline { flex-basis: 100%; }
      }
      @media (max-width: 760px) {
        .dsg-info-grid { grid-template-columns: 1fr 1fr; }
        .dsg-section { padding: 16px; }
      }
      @media (max-width: 520px) {
        .dsg-info-grid { grid-template-columns: 1fr; }
        .dsg-card-actions { width: 100%; }
        .dsg-brand-mark { width: 32px; height: 32px; }
        .dsg-title { font-size: 18px; }
      }`

    const api = async (path, options = {}) => {
      const response = await fetch('/api/session-gateway' + path, {
        credentials: 'same-origin',
        ...options,
        headers: {
          'content-type': 'application/json',
          ...(options.headers || {}),
        },
      })
      let body = {}
      try { body = await response.json() } catch { body = {} }
      if (!response.ok || body.ok === false) {
        throw new Error(body.message || body.code || ('HTTP ' + response.status))
      }
      return body
    }

    const fmt = (value) => {
      if (value === null || value === undefined || value === '') return '—'
      const time = typeof value === 'number' ? value : Date.parse(value)
      if (!Number.isFinite(time)) return String(value)
      return new Date(time).toLocaleString()
    }

    const Badge = (text, tone, title) => h('span', { className: 'dsg-badge' + (tone === 'ok' ? ' dsg-badge-ok' : tone === 'warn' ? ' dsg-badge-warn' : ''), ...(title ? { title } : {}) }, text)

    function Section(props) {
      return h('section', { className: 'dsg-section' + (props.className ? ' ' + props.className : '') },
        h('div', { className: 'dsg-section-head' },
          h('div', null,
            h('h3', { className: 'dsg-h3' }, props.title),
            props.hint ? h('div', { className: 'dsg-hint', style: { marginTop: 2 } }, props.hint) : null),
          props.actions || null),
        props.children)
    }

    function Icon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 18
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true, fill: 'none' },
        h('path', { d: 'M9 7h6a5 5 0 0 1 0 10H9', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
        h('path', { d: 'M9 7h6', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
        h('circle', { cx: 9, cy: 12, r: 1.6, fill: 'currentColor' }),
        h('circle', { cx: 15, cy: 12, r: 1.6, fill: 'currentColor' }))
    }

    let translate = null
    const t = (key) => (translate === null ? key : translate(key))

    function Page() {
      const [data, setData] = useState({ status: null, sources: [], connections: [], skill: null })
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [freshTokens, setFreshTokens] = useState({})
      const [copiedKey, setCopiedKey] = useState('')
      const [draftOpen, setDraftOpen] = useState(false)
      const [newName, setNewName] = useState('')
      const [newOrigin, setNewOrigin] = useState('')
      const [newTtl, setNewTtl] = useState('')
      const [draftScopes, setDraftScopes] = useState(['sessions:read', 'sessions:send', 'tasks:read', 'approvals:decide'])
      const [helpOpen, setHelpOpen] = useState(null)
      const [infoOpen, setInfoOpen] = useState(false)
      const [pickerSourceId, setPickerSourceId] = useState(null)
      const [pickerLoading, setPickerLoading] = useState(false)
      const [pickerGroups, setPickerGroups] = useState([])
      const [pickerQuery, setPickerQuery] = useState('')
      const [pickerTab, setPickerTab] = useState(null)
      const [pickerPage, setPickerPage] = useState(0)
      const [connectionsOpen, setConnectionsOpen] = useState(false)
      const [connections, setConnections] = useState([])
      const [connectionsLoading, setConnectionsLoading] = useState(false)
      const [connectionPages, setConnectionPages] = useState({})
      const [connectionTab, setConnectionTab] = useState(null)

      const load = useCallback(async () => {
        const results = await Promise.allSettled([
          api('/admin/status'),
          api('/admin/sources'),
          api('/admin/skill'),
        ])
        const value = (index, fallback) => (results[index].status === 'fulfilled' ? results[index].value : fallback)
        const failure = results.find((entry) => entry.status === 'rejected')
        setError(failure === undefined ? '' : String(failure.reason?.message || failure.reason))
        setData({
          status: value(0, null),
          sources: value(1, { items: [] }).items,
          skill: value(2, null),
        })
      }, [])

      const loadConnections = useCallback(async () => {
        setConnectionsLoading(true)
        setError('')
        try {
          const body = await api('/admin/connections?limit=200')
          setConnections(body.items || [])
        } catch (caught) {
          setError(caught?.message || String(caught))
        } finally {
          setConnectionsLoading(false)
        }
      }, [])

      const toggleConnections = () => {
        const next = !connectionsOpen
        setConnectionsOpen(next)
        if (next) void loadConnections()
      }

      useEffect(() => {
        void load()
        const id = setInterval(() => { void load() }, 5000)
        return () => clearInterval(id)
      }, [load])

      const run = async (action) => {
        setBusy(true)
        setError('')
        try {
          await action()
          await load()
        } catch (caught) {
          setError(caught?.message || String(caught))
        } finally {
          setBusy(false)
        }
      }

      const copy = async (text, key) => {
        try {
          await navigator.clipboard.writeText(text)
          setCopiedKey(key)
          setTimeout(() => setCopiedKey(''), 1500)
        } catch {
          setError(t('copy'))
        }
      }

      const toggleDraft = () => {
        setDraftOpen((open) => !open)
        setError('')
      }

      const installSkill = () => {
        void run(async () => {
          await api('/admin/skill/install', { method: 'POST', body: '{}' })
        })
      }

      const createSource = (event) => {
        event.preventDefault()
        if (newName.trim() === '') return
        const ttl = Number(newTtl)
        const body = {
          name: newName.trim(),
          origin: newOrigin.trim(),
          scopes: draftScopes,
        }
        if (Number.isFinite(ttl) && ttl > 0) body.ttlHours = ttl
        void run(async () => {
          const response = await api('/admin/sources', { method: 'POST', body: JSON.stringify(body) })
          setFreshTokens((current) => ({
            ...current,
            [response.source.id]: {
              token: response.credential.token,
              fileName: response.credential.tokenFile?.fileName || '',
            },
          }))
          setDraftOpen(false)
          setNewName('')
          setNewOrigin('')
          setNewTtl('')
          setDraftScopes(['sessions:read', 'sessions:send', 'tasks:read', 'approvals:decide'])
        })
      }

      const toggleDraftScope = (scope) => {
        setDraftScopes((current) => current.includes(scope)
          ? (current.length === 1 ? current : current.filter((entry) => entry !== scope))
          : [...current, scope])
      }

      const rotate = (source) => {
        if (!window.confirm(t('confirmRotate'))) return
        const scopes = source.activeToken ? source.activeToken.scopes : source.latestToken?.scopes
        void run(async () => {
          const body = await api('/admin/sources/' + encodeURIComponent(source.id) + '/rotate', {
            method: 'POST',
            body: JSON.stringify(scopes ? { scopes } : {}),
          })
          setFreshTokens((current) => ({
            ...current,
            [source.id]: {
              token: body.credential.token,
              fileName: body.credential.tokenFile?.fileName || '',
            },
          }))
        })
      }

      const revoke = (source) => {
        if (!window.confirm(t('confirmRevoke'))) return
        void run(async () => {
          await api('/admin/sources/' + encodeURIComponent(source.id) + '/revoke', { method: 'POST', body: '{}' })
          setFreshTokens((current) => {
            const next = { ...current }
            delete next[source.id]
            return next
          })
        })
      }

      const removeSource = (source) => {
        if (!window.confirm(t('confirmDelete'))) return
        void run(async () => {
          await api('/admin/sources/' + encodeURIComponent(source.id), { method: 'DELETE' })
          setFreshTokens((current) => {
            const next = { ...current }
            delete next[source.id]
            return next
          })
          if (pickerSourceId === source.id) setPickerSourceId(null)
        })
      }

      const loadPicker = async () => {
        setPickerLoading(true)
        setError('')
        try {
          const body = await api('/admin/sessions')
          setPickerGroups(body.groups || [])
          setPickerTab(null)
          setPickerPage(0)
        } catch (caught) {
          setError(caught?.message || String(caught))
        } finally {
          setPickerLoading(false)
        }
      }

      const togglePicker = (source) => {
        if (pickerSourceId === source.id) {
          setPickerSourceId(null)
          return
        }
        setPickerSourceId(source.id)
        setPickerQuery('')
        setPickerPage(0)
        setPickerTab(null)
        void loadPicker()
      }

      const addGrant = (source, session) => {
        void run(async () => {
          await api('/admin/sources/' + encodeURIComponent(source.id) + '/sessions', {
            method: 'POST',
            body: JSON.stringify({ sessionId: session.id, title: session.title }),
          })
        })
      }

      const removeGrant = (source, sessionId) => {
        void run(async () => {
          await api('/admin/sources/' + encodeURIComponent(source.id) + '/sessions/' + encodeURIComponent(sessionId), { method: 'DELETE' })
        })
      }

      const updateGrant = (source, sessionId, patch) => {
        void run(async () => {
          await api('/admin/sources/' + encodeURIComponent(source.id) + '/sessions/' + encodeURIComponent(sessionId), { method: 'PATCH', body: JSON.stringify(patch) })
        })
      }

      const hideFresh = (sourceId) => {
        setFreshTokens((current) => {
          const next = { ...current }
          delete next[sourceId]
          return next
        })
      }

      const query = pickerQuery.trim().toLowerCase()
      const groupTitle = (group) => group.ungrouped ? t('ungrouped') : group.title === 'default-workspace' ? t('defaultWorkspace') : (group.title || group.path || t('ungrouped'))
      const visibleGroups = pickerGroups
        .map((group) => ({
          ...group,
          sessions: group.sessions.filter((item) => query === '' || item.title.toLowerCase().includes(query) || item.id.toLowerCase().includes(query)),
        }))
        .filter((group) => group.sessions.length > 0)
      const activePickerGroup = visibleGroups.find((group) => group.id === pickerTab) || visibleGroups[0] || null
      const pickerPageCount = activePickerGroup === null ? 1 : Math.max(1, Math.ceil(activePickerGroup.sessions.length / 10))
      const pickerPageIndex = Math.min(pickerPage, pickerPageCount - 1)
      const pickerSessions = activePickerGroup === null ? [] : activePickerGroup.sessions.slice(pickerPageIndex * 10, (pickerPageIndex + 1) * 10)

      const displayName = (title) => (typeof title === 'string' && title.trim() !== '' ? title : t('unnamed'))
      const totalGrants = data.sources.reduce((total, source) => total + source.grants.length, 0)

      const tokenState = (source) => {
        const token = source.activeToken || source.latestToken
        if (token === null) return Badge(t('noToken'))
        if (token.revokedAt !== null) return Badge(t('revoked'))
        if (token.expiresAt !== null && token.expiresAt <= Date.now()) return Badge(t('expired'))
        return Badge(t('active'), 'ok')
      }

      const scopeLabel = (scope) => ({
        'sessions:read': t('scopeRead'),
        'sessions:send': t('scopeSend'),
        'tasks:read': t('scopeTasks'),
        'approvals:decide': t('scopeApprove'),
      }[scope] || scope)

      const idChip = (sessionId, prefix) => h('button', {
        className: 'dsg-id-chip',
        'aria-label': sessionId,
        onClick: () => { void copy(sessionId, prefix + ':' + sessionId) },
      },
        copiedKey === prefix + ':' + sessionId ? t('copied') : 'ID',
        h('span', { className: 'dsg-id-tooltip' }, sessionId))

      const grantRow = (source, grant, index) => h('div', { key: grant.sessionId, className: 'dsg-grant' + (index === 0 ? ' dsg-grant-first' : '') },
        h('div', { className: 'dsg-grant-main' },
          h('div', { className: 'dsg-grant-title' },
            h('span', { className: 'dsg-index' }, String(index + 1)),
            h('span', null, displayName(grant.title)),
            idChip(grant.sessionId, 'grant:' + source.id),
            Badge(grant.live ? t('live') : t('offline'), grant.live ? 'ok' : null, t('liveHint')))),
        h('div', { className: 'dsg-grant-controls' },
          h('label', { className: 'dsg-check', title: t('steerHint') },
            h('input', { type: 'checkbox', checked: grant.allowSteer, onChange: (event) => updateGrant(source, grant.sessionId, { allowSteer: event.target.checked }) }),
            t('steer')),
          h('label', { className: 'dsg-select-wrap' },
            t('approval'),
            h('select', {
              className: 'dsg-input',
              value: grant.approvalMode,
              onChange: (event) => updateGrant(source, grant.sessionId, { approvalMode: event.target.value }),
            },
              h('option', { value: 'delegated' }, t('delegated')),
              h('option', { value: 'human' }, t('human')))),
          h('label', { className: 'dsg-number' },
            t('maxPending'),
            h('input', {
              className: 'dsg-input',
              type: 'number',
              min: 1,
              max: 20,
              key: source.id + ':' + grant.sessionId + ':' + String(grant.maxPendingPerSource),
              defaultValue: grant.maxPendingPerSource,
              onBlur: (event) => {
                const value = Number(event.target.value)
                if (Number.isInteger(value) && value !== grant.maxPendingPerSource) updateGrant(source, grant.sessionId, { maxPendingPerSource: value })
              },
            })),
          h('button', { className: 'dsg-link dsg-link-danger', onClick: () => removeGrant(source, grant.sessionId), disabled: busy }, t('remove'))))

      const pickerRow = (source, session, number) => {
        const granted = source.grants.some((grant) => grant.sessionId === session.id)
        return h('div', { key: session.id, className: 'dsg-pick-row' },
          h('div', { className: 'dsg-pick-main' },
            h('div', { className: 'dsg-pick-title' },
              h('span', { className: 'dsg-index' }, String(number)),
              h('span', null, displayName(session.title)),
              idChip(session.id, 'pick:' + source.id),
              Badge(session.live ? t('live') : t('offline'), session.live ? 'ok' : null, t('liveHint')))),
          granted
            ? Badge(t('grants'))
            : h('button', { className: 'dsg-btn dsg-btn-sm dsg-btn-primary', onClick: () => addGrant(source, session), disabled: busy }, t('addSession')))
      }

      const picker = (source) => h('div', { className: 'dsg-picker' },
        h('input', {
          className: 'dsg-input',
          placeholder: t('pickerSearchPlaceholder'),
          value: pickerQuery,
          onChange: (event) => { setPickerQuery(event.target.value); setPickerPage(0) },
        }),
        pickerLoading
          ? h('div', { className: 'dsg-hint' }, t('pickerLoading'))
          : visibleGroups.length === 0
            ? h('div', { className: 'dsg-hint' }, t('pickerEmpty'))
            : h('div', null,
              h('div', { className: 'dsg-tabs' }, visibleGroups.map((group) => h('button', {
                key: group.id,
                type: 'button',
                className: 'dsg-tab' + (activePickerGroup !== null && group.id === activePickerGroup.id ? ' dsg-tab-active' : ''),
                onClick: () => { setPickerTab(group.id); setPickerPage(0) },
              },
                h('span', null, groupTitle(group)),
                h('span', { className: 'dsg-tab-count' }, String(group.sessions.length))))),
              h('div', { className: 'dsg-picker-list' }, pickerSessions.map((session, index) => pickerRow(source, session, pickerPageIndex * 10 + index + 1))),
              pickerPageCount > 1
                ? h('div', { className: 'dsg-pager' },
                  h('button', { className: 'dsg-link', disabled: pickerPageIndex === 0, onClick: () => setPickerPage(pickerPageIndex - 1) }, t('prev')),
                  h('span', { className: 'dsg-hint' }, (pickerPageIndex + 1) + ' / ' + pickerPageCount),
                  h('button', { className: 'dsg-link', disabled: pickerPageIndex >= pickerPageCount - 1, onClick: () => setPickerPage(pickerPageIndex + 1) }, t('next')))
                : null))

      const tokenSection = (source) => {
        const fresh = freshTokens[source.id]
        if (fresh === undefined) return null
        return h('div', { className: 'dsg-token-fresh' },
          h('div', { className: 'dsg-token-fresh-head' },
            h('span', { className: 'dsg-token-fresh-title' }, t('tokenFreshTitle')),
            h('button', { className: 'dsg-link', onClick: () => hideFresh(source.id) }, t('hide'))),
          h('div', { className: 'dsg-token-row' },
            h('code', { className: 'dsg-token-value' }, fresh.token),
            h('button', { className: 'dsg-btn dsg-btn-sm', onClick: () => { void copy(fresh.token, 'token:' + source.id) } }, copiedKey === 'token:' + source.id ? t('copied') : t('copy'))))
      }

      const sourceCard = (source) => {
        const pickerOpen = pickerSourceId === source.id
        const token = source.activeToken || source.latestToken
        const scopes = token && Array.isArray(token.scopes) ? token.scopes : []
        const tokenInline = h('div', { className: 'dsg-card-inline' },
          h('div', { className: 'dsg-card-inline-row' },
            h('div', { className: 'dsg-token-strip' },
              h('span', null, t('scopes') + ': ' + (scopes.length > 0 ? scopes.map(scopeLabel).join(' / ') : '—')),
              h('span', { className: 'dsg-sep' }, '·'),
              h('span', null, token && token.expiresAt !== null ? fmt(token.expiresAt) : t('neverExpires'))),
            source.tokenFile === null
              ? h('span', { className: 'dsg-hint' }, t('noTokenFile'))
              : h('button', {
                className: 'dsg-file-chip',
                title: source.tokenFile.fileName,
                onClick: () => { void copy(source.tokenFile.fileName, 'file:' + source.id) },
              }, copiedKey === 'file:' + source.id ? t('copied') : t('copyTokenFile'))))
        return h('article', { key: source.id, className: 'dsg-card' },
          h('div', { className: 'dsg-card-head' },
            h('div', { className: 'dsg-card-identity' },
              h('div', { className: 'dsg-avatar' }, String(source.name || '?').trim().slice(0, 1).toUpperCase()),
              h('div', { style: { minWidth: 0 } },
                h('div', { className: 'dsg-card-title' }, h('span', null, source.name), tokenState(source)),
                source.origin ? h('div', { className: 'dsg-meta' }, h('span', null, source.origin)) : null)),
            tokenInline,
            h('div', { className: 'dsg-card-actions' },
              h('button', { className: 'dsg-btn dsg-btn-sm', onClick: () => rotate(source), disabled: busy }, t('rotate')),
              h('button', { className: 'dsg-btn dsg-btn-sm', onClick: () => revoke(source), disabled: busy || source.activeToken === null }, t('revoke')),
              h('button', { className: 'dsg-btn dsg-btn-sm dsg-btn-danger', onClick: () => removeSource(source), disabled: busy }, t('delete')))),

          tokenSection(source),

          h('div', { className: 'dsg-grants' },
            h('div', { className: 'dsg-grants-head' },
              h('div', { className: 'dsg-grants-title' }, t('grants'), h('span', { className: 'dsg-count' }, String(source.grants.length))),
              h('button', { className: 'dsg-btn dsg-btn-sm', onClick: () => togglePicker(source), disabled: busy }, pickerOpen ? t('closePicker') : t('addSession'))),
            pickerOpen ? picker(source) : null,
            source.grants.length === 0
              ? h('div', { className: 'dsg-hint' }, t('noGrants'))
              : source.grants.map((grant, index) => grantRow(source, grant, index))))
      }

      const draftScopesUi = h('div', { className: 'dsg-scopes' },
        [
          ['sessions:read', t('scopeRead')],
          ['sessions:send', t('scopeSend')],
          ['tasks:read', t('scopeTasks')],
          ['approvals:decide', t('scopeApprove')],
        ].map(([scope, label]) => h('label', { key: scope, className: 'dsg-scope' },
          h('input', { type: 'checkbox', checked: draftScopes.includes(scope), onChange: () => toggleDraftScope(scope) }),
          label)))

      const draftCard = draftOpen
        ? h('form', { className: 'dsg-draft', onSubmit: createSource },
          h('div', { className: 'dsg-draft-head' },
            h('div', { className: 'dsg-draft-title' }, t('newAuthorization')),
            h('button', { type: 'button', className: 'dsg-btn dsg-btn-sm', onClick: toggleDraft }, t('cancel'))),
          h('div', { className: 'dsg-hint' }, t('newAuthorizationHint')),
          h('div', { className: 'dsg-form-grid' },
            h('label', { className: 'dsg-field' },
              h('span', null, t('sourceName')),
              h('input', { className: 'dsg-input', placeholder: t('sourcePlaceholder'), value: newName, onChange: (event) => setNewName(event.target.value) })),
            h('label', { className: 'dsg-field' },
              h('span', null, t('originLabel')),
              h('input', { className: 'dsg-input', placeholder: t('originPlaceholder'), value: newOrigin, onChange: (event) => setNewOrigin(event.target.value) })),
            h('label', { className: 'dsg-field' },
              h('span', null, t('ttl')),
              h('input', { className: 'dsg-input', type: 'number', min: 1, placeholder: t('ttlPlaceholder'), value: newTtl, onChange: (event) => setNewTtl(event.target.value) }))),
          h('div', null, h('div', { className: 'dsg-hint', style: { marginBottom: 4 } }, t('scopes')), draftScopesUi),
          h('div', null,
            h('button', { type: 'submit', className: 'dsg-btn dsg-btn-primary', disabled: busy || newName.trim() === '' }, t('createToken'))))
        : null

      const CONNECTION_PAGE_SIZE = 5
      const connectionGroups = (() => {
        const groups = new Map()
        for (const row of connections) {
          const key = row.sourceId || '__owner'
          let group = groups.get(key)
          if (group === undefined) {
            group = { id: key, name: row.sourceName || (key === '__owner' ? t('ownerActions') : key), rows: [], latest: 0 }
            groups.set(key, group)
          }
          group.rows.push(row)
          if (!Number.isFinite(group.latest) || row.ts > group.latest) group.latest = row.ts
        }
        return [...groups.values()].sort((a, b) => b.latest - a.latest)
      })()
      const activeConnectionGroup = connectionGroups.find((group) => group.id === connectionTab) || connectionGroups[0] || null

      const connectionRow = (row, index) => h('tr', { key: String(row.ts) + ':' + String(index) },
        h('td', { style: { whiteSpace: 'nowrap' } }, fmt(row.ts)),
        h('td', { className: 'dsg-mono', style: { fontSize: 11 } }, (row.method || '') + ' ' + (row.path || '')),
        h('td', null, String(row.status)),
        h('td', { className: 'dsg-mono', style: { fontSize: 11 } }, row.remote || '—'),
        h('td', { style: { whiteSpace: 'nowrap' } }, (row.latencyMs ?? 0) + ' ms'))

      const connectionTable = (group) => {
        const pageCount = Math.max(1, Math.ceil(group.rows.length / CONNECTION_PAGE_SIZE))
        const page = Math.min(connectionPages[group.id] || 0, pageCount - 1)
        const rows = group.rows.slice(page * CONNECTION_PAGE_SIZE, (page + 1) * CONNECTION_PAGE_SIZE)
        return h('div', { key: group.id, className: 'dsg-conn-group' },
          h('div', { style: { overflowX: 'auto' } },
            h('table', { className: 'dsg-table' },
              h('thead', null, h('tr', null, [t('time'), t('request'), t('status'), t('remote'), t('latency')].map((label) => h('th', { key: label }, label)))),
              h('tbody', null, rows.map(connectionRow)))),
          pageCount > 1 ? h('div', { className: 'dsg-pager', style: { padding: '8px 12px' } },
            h('button', { className: 'dsg-link', disabled: page === 0, onClick: () => setConnectionPages((current) => ({ ...current, [group.id]: page - 1 })) }, t('prev')),
            h('span', { className: 'dsg-hint' }, (page + 1) + ' / ' + pageCount),
            h('button', { className: 'dsg-link', disabled: page >= pageCount - 1, onClick: () => setConnectionPages((current) => ({ ...current, [group.id]: page + 1 })) }, t('next'))) : null)
      }

      const origin = data.status?.origin || 'http://127.0.0.1:<port>'
      const gatewayBase = origin + '/api/session-gateway'
      const mcpPath = data.status?.mcpPath || '<package>/mcp/gateway-mcp.mjs'
      const httpSnippet = 'curl -H "Authorization: Bearer <token>" \\\n  ' + gatewayBase + '/v1/sessions'
      const mcpSnippet = JSON.stringify({
        mcpServers: {
          'dsh-session-gateway': {
            command: 'node',
            args: [mcpPath],
            env: {
              DSH_GATEWAY_URL: gatewayBase,
              DSH_GATEWAY_TOKEN: '<token>',
            },
          },
        },
      }, null, 2)

      const skill = data.skill
      const skillInstalled = skill !== null && skill.installed === true
      const skillUpdate = skill !== null && skill.updateAvailable === true
      const skillStatusText = skill === null
        ? '—'
        : !skillInstalled
          ? t('skillNotInstalled')
          : t('skillInstalled') + ' v' + (skill.installedVersion || '?') + (skillUpdate ? ' · ' + t('skillUpdateAvailable') + ' v' + skill.bundledVersion : '')
      const skillLabel = !skillInstalled ? t('skillInstall') : skillUpdate ? t('skillUpdateButton') : t('skillReinstall')

      const serviceInfo = infoOpen
        ? h('div', { className: 'dsg-info-grid' },
          h('div', { className: 'dsg-info dsg-info-address' },
            h('span', null, t('origin')),
            h('div', { className: 'dsg-info-row' },
              h('code', null, origin),
              h('button', { className: 'dsg-link', onClick: () => { void copy(origin, 'origin') } }, copiedKey === 'origin' ? t('copied') : t('copy')))),
          h('div', { className: 'dsg-info dsg-info-version' },
            h('span', null, t('version')),
            h('div', { className: 'dsg-info-row' }, h('span', null, data.status?.version || '—'))),
          h('div', { className: 'dsg-info dsg-info-dir' },
            h('span', null, t('stateDir')),
            h('div', { className: 'dsg-info-row' }, h('code', { title: data.status?.dir || '' }, data.status?.dir || '—'))),
          h('div', { className: 'dsg-info dsg-info-auth' },
            h('span', null, t('authorization')),
            h('div', { className: 'dsg-info-row' }, h('span', null, String(data.sources.length) + ' ' + t('cards') + ' · ' + String(totalGrants) + ' ' + t('grantsCount')))))
        : null

      const accessPanel = helpOpen === null
        ? null
        : helpOpen === 'http'
          ? h('div', { className: 'dsg-panel' },
            h('div', { className: 'dsg-hint' }, t('httpHint')),
            h('pre', { className: 'dsg-pre' }, httpSnippet),
            h('div', null, h('button', { className: 'dsg-btn dsg-btn-sm', onClick: () => { void copy(httpSnippet, 'http') } }, copiedKey === 'http' ? t('copied') : t('copy'))))
          : h('div', { className: 'dsg-panel' },
            h('div', { className: 'dsg-hint' }, t('mcpHint')),
            h('pre', { className: 'dsg-pre' }, mcpSnippet),
            h('div', null, h('button', { className: 'dsg-btn dsg-btn-sm', onClick: () => { void copy(mcpSnippet, 'mcp') } }, copiedKey === 'mcp' ? t('copied') : t('copy'))),
            h('ol', { className: 'dsg-steps' }, t('mcpSteps').split('\n').map((line) => h('li', { key: line }, line.replace(/^\d+\.\s*/u, '')))),
            h('div', { className: 'dsg-hint' }, t('mcpNote')))

      const connectionBody = !connectionsOpen
        ? null
        : connectionsLoading && connections.length === 0
          ? h('div', { className: 'dsg-hint' }, t('connectionsLoading'))
          : connectionGroups.length === 0
            ? h('div', { className: 'dsg-empty' }, t('empty'))
            : h('div', { className: 'dsg-conn' },
              h('div', { className: 'dsg-tabs' }, connectionGroups.map((group) => h('button', {
                key: group.id,
                type: 'button',
                className: 'dsg-tab' + (activeConnectionGroup !== null && group.id === activeConnectionGroup.id ? ' dsg-tab-active' : ''),
                onClick: () => setConnectionTab(group.id),
              },
                h('span', null, group.name),
                h('span', { className: 'dsg-tab-count' }, String(group.rows.length))))),
              activeConnectionGroup === null ? null : connectionTable(activeConnectionGroup))

      return h('div', { className: 'dsg-page' },
        h('style', null, CSS),
        h('div', { className: 'dsg-head' },
          h('div', { className: 'dsg-brand' },
            h('div', { className: 'dsg-brand-mark' }, h(Icon, { size: 20 })),
            h('div', null,
              h('div', { className: 'dsg-title' }, t('title')),
              h('div', { className: 'dsg-sub' }, t('subtitle')))),
          h('div', { className: 'dsg-head-actions' },
            h('span', { className: 'dsg-version' }, data.status?.version ? 'v' + data.status.version : '—'),
            h('button', { className: 'dsg-btn', onClick: () => { void load() }, disabled: busy }, t('refresh')))),

        error !== ''
          ? h('div', { className: 'dsg-error' },
            t('errorPrefix') + error,
            h('div', { className: 'dsg-hint', style: { marginTop: 3 } }, t('authHint')))
          : null,

        h('section', { className: 'dsg-section dsg-service-card' },
          h('div', { className: 'dsg-service-bar' },
            h('div', { className: 'dsg-skill-compact' },
              h('div', { className: 'dsg-skill-line' },
                h('span', { className: 'dsg-skill-label' }, t('skillTitle')),
                h('span', { className: 'dsg-skill-name dsg-mono' }, skill && skill.name ? skill.name : 'dsh-session-gateway'),
                Badge(skillStatusText, skillUpdate ? 'warn' : skillInstalled ? 'ok' : null)),
              h('div', { className: 'dsg-hint' }, t('skillHint'))),
            h('div', { className: 'dsg-service-actions' },
              h('button', {
                className: 'dsg-btn dsg-btn-sm dsg-btn-primary',
                onClick: installSkill,
                disabled: busy || skill === null,
              }, skillLabel),
              h('button', { className: 'dsg-btn dsg-btn-sm' + (helpOpen === 'http' ? ' dsg-btn-primary' : ''), onClick: () => setHelpOpen(helpOpen === 'http' ? null : 'http') }, t('httpAccess')),
              h('button', { className: 'dsg-btn dsg-btn-sm' + (helpOpen === 'mcp' ? ' dsg-btn-primary' : ''), onClick: () => setHelpOpen(helpOpen === 'mcp' ? null : 'mcp') }, t('mcpAccess')),
              h('button', { className: 'dsg-btn dsg-btn-sm' + (infoOpen ? ' dsg-btn-primary' : ''), onClick: () => setInfoOpen(!infoOpen) }, infoOpen ? t('hideServiceInfo') : t('serviceInfo')))),
          serviceInfo,
          accessPanel),

        h(Section, {
          title: t('authorization'),
          className: 'dsg-auth-section',
          actions: h('button', { className: 'dsg-btn dsg-btn-sm ' + (draftOpen ? '' : 'dsg-btn-primary'), onClick: toggleDraft, disabled: busy }, t('newAuthorization')),
        },
          draftCard,
          data.sources.length === 0
            ? h('div', { className: 'dsg-empty' }, t('emptyAuth'))
            : data.sources.map(sourceCard)),

        h(Section, {
          title: t('connections'),
          actions: h('div', { className: 'dsg-access' },
            connectionsOpen ? h('button', { className: 'dsg-btn dsg-btn-sm', onClick: () => { void loadConnections() }, disabled: connectionsLoading }, t('refreshRecords')) : null,
            h('button', { className: 'dsg-btn dsg-btn-sm', onClick: toggleConnections }, connectionsOpen ? t('collapse') : t('expand'))),
        }, connectionBody))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const disposeZh = ctx.locale.register('session-gateway', 'zh', zh)
          const disposeEn = ctx.locale.register('session-gateway', 'en', en)
          translate = ctx.locale.bind('session-gateway')
          return () => {
            translate = null
            disposeZh()
            disposeEn()
          }
        })
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'session-gateway',
          order: 55,
          label: () => t('nav'),
        }, Page)))
        ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'session-gateway',
          order: 55,
        }, Icon)))
        ctx.effect(() => ctx.slots.register({
          name: 'main',
          key: 'session-gateway',
        }, () => h('div', { style: { height: '100%', overflowY: 'auto', padding: '20px 24px', boxSizing: 'border-box' } }, h(Page))))
        ctx.effect(() => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'session-gateway',
          order: 55,
          label: () => t('nav'),
        }, (owner = {}) => h(Icon, { size: owner.size ?? 16 })))
      },
    }
  },
})
