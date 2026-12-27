import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  addEdge,
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
} from '@xyflow/react'
import {
  Activity,
  AlertCircle,
  ClipboardCheck,
  Download,
  FileCode2,
  FileSpreadsheet,
  KeyRound,
  Loader2,
  Maximize2,
  Minimize2,
  Moon,
  Play,
  PlusCircle,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Sun,
  Terminal,
  Wifi,
  WifiOff,
  Workflow,
} from 'lucide-react'
import { api, downloadFile } from './api'
import {
  ApiExecutorConfigPanel,
  validateApiExecutorConfig,
  type ApiExecutorDraftState,
} from './components/ApiExecutorConfigPanel'
import { FunctionalWorkspace } from './components/FunctionalWorkspace'
import { ImportCasesModal } from './components/ImportCasesModal'
import { ReviewModal } from './components/ReviewModal'
import { RunReportPanel } from './components/RunReportPanel'
import {
  ScreenshotLightbox,
  extractScreenshotsFromOutput,
} from './components/ScreenshotLightbox'
import { SettingsModal } from './components/SettingsModal'
import { TestNode, type TestNodeData } from './components/TestNode'
import {
  applyTheme,
  resolveInitialTheme,
  saveTheme,
  subscribeSystemThemeChange,
  type ThemeMode,
} from './utils/theme'
import {
  executionStatusBadgeClass,
  executionStatusLabel,
  extractNodeVerdict,
  resolveRunVerdict,
  verdictBadgeClass,
  verdictLabel,
} from './utils/verdict'
import {
  extractFailedAiGenNodes,
  extractLLMErrorKind,
  formatLLMErrorKind,
  isNodeMockGenerated,
  isOutputMockGenerated,
  isRunMockGenerated,
  migrateDeprecatedDeepSeekConfig,
  redactSensitiveText,
} from './utils/llmDiagnosis'
import type {
  LLMConfig,
  NodeExecutionState,
  PluginMeta,
  ScreenshotArtifact,
  SseConnectionStatus,
  TestCaseItem,
  WorkflowDefinition,
  WorkflowRun,
} from './types'

const nodeTypes = { testNode: TestNode }

const MAX_SSE_RETRIES = 5

const PRIVACY_REMINDER =
  '本地运行；请勿输入公司/客户敏感材料，云端模型会收到你填写的内容；可使用 Mock 模式'

const DEFAULT_LLM: LLMConfig = {
  provider: 'deepseek',
  base_url: 'https://api.deepseek.com/v1',
  api_key: '',
  model: 'deepseek-flash',
  mock_mode: false,
}

export default function App() {
  const [theme, setTheme] = useState<ThemeMode>(() => resolveInitialTheme())
  const [mainMode, setMainMode] = useState<'functional' | 'api'>('functional')
  const [apiViewMounted, setApiViewMounted] = useState(false)
  const mainModeRef = useRef<'functional' | 'api'>('functional')
  mainModeRef.current = mainMode

  const [plugins, setPlugins] = useState<PluginMeta[]>([])
  const [workflow, setWorkflow] = useState<WorkflowDefinition | null>(null)
  const [initialLoading, setInitialLoading] = useState(true)
  const [initialError, setInitialError] = useState<string | null>(null)

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([])
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([])
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'config' | 'logs' | 'report'>('config')
  const [panelExpanded, setPanelExpanded] = useState(false)

  const [llmConfig, setLlmConfig] = useState<LLMConfig>(
    () => migrateDeprecatedDeepSeekConfig(DEFAULT_LLM).config,
  )
  const [showSettings, setShowSettings] = useState(false)
  const [showImportModal, setShowImportModal] = useState(false)
  const [lightboxArtifact, setLightboxArtifact] = useState<ScreenshotArtifact | null>(null)

  const [currentRun, setCurrentRun] = useState<WorkflowRun | null>(null)
  const [reportRefreshTrigger, setReportRefreshTrigger] = useState(0)
  const [logs, setLogs] = useState<Array<{ nodeId: string; message: string }>>([])
  const [showReviewModal, setShowReviewModal] = useState(false)
  const [saving, setSaving] = useState(false)
  const [running, setRunning] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [apiExecutorDrafts, setApiExecutorDrafts] = useState<Record<string, ApiExecutorDraftState>>(
    {},
  )

  const [sseStatus, setSseStatus] = useState<SseConnectionStatus>('idle')
  const [sseAttempt, setSseAttempt] = useState(0)

  const eventSourceRef = useRef<EventSource | null>(null)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reconnectAttemptRef = useRef(0)
  const activeStreamRunIdRef = useRef<string | null>(null)
  const streamClosedIntentionallyRef = useRef(false)

  useEffect(() => {
    applyTheme(theme)
  }, [theme])

  useEffect(() => {
    return subscribeSystemThemeChange((nextTheme) => {
      setTheme(nextTheme)
    })
  }, [])

  const handleToggleTheme = useCallback(() => {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark'
    applyTheme(next)
    saveTheme(next)
    setTheme(next)
  }, [theme])

  const notify = useCallback((msg: string) => {
    setToast(msg)
    setTimeout(() => setToast((prev) => (prev === msg ? null : prev)), 3000)
  }, [])

  const closeRunStream = useCallback(() => {
    streamClosedIntentionallyRef.current = true
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    eventSourceRef.current?.close()
    eventSourceRef.current = null
  }, [])

  const syncCanvasFromWorkflow = useCallback(
    (wf: WorkflowDefinition, nodeStates?: Record<string, NodeExecutionState>) => {
      setNodes(
        wf.nodes.map((n) => {
          const st = nodeStates?.[n.id]
          const verdictInfo = extractNodeVerdict(st)
          return {
            id: n.id,
            type: 'testNode',
            position: n.position,
            data: {
              label: n.label,
              pluginType: n.type,
              status: st?.status || 'pending',
              verdict: verdictInfo.verdict,
              verdictSummary: verdictInfo.summary,
              durationMs: st?.duration_ms,
              error: st?.error,
              isMockGenerated: isNodeMockGenerated(st),
              canMockFallback:
                n.type === 'ai_case_generator' &&
                st?.status === 'failed' &&
                extractLLMErrorKind(st.error, st.logs) !== null,
              onOpenReview: () => setShowReviewModal(true),
            } satisfies TestNodeData,
          }
        }),
      )
      setEdges(
        wf.edges.map((e) => ({
          id: e.id,
          source: e.source,
          target: e.target,
          animated: Boolean(
            nodeStates?.[e.source]?.status === 'running' || nodeStates?.[e.target]?.status === 'running',
          ),
          style: { stroke: '#6366f1', strokeWidth: 2 },
        })),
      )
    },
    [setEdges, setNodes],
  )

  const loadInitialData = useCallback(async () => {
    setInitialLoading(true)
    setInitialError(null)
    try {
      const [pluginList, wfList] = await Promise.all([api.listPlugins(), api.listWorkflows()])
      setPlugins(pluginList)
      setApiExecutorDrafts({})
      if (wfList.length > 0) {
        setWorkflow(wfList[0])
        setSelectedNodeId(wfList[0].nodes[0]?.id ?? null)
        syncCanvasFromWorkflow(wfList[0])
      } else {
        setWorkflow(null)
      }
    } catch (err) {
      setInitialError(`加载后端失败：${(err as Error).message}`)
    } finally {
      setInitialLoading(false)
    }
  }, [syncCanvasFromWorkflow])

  useEffect(() => {
    void loadInitialData()
    return () => {
      closeRunStream()
    }
  }, [loadInitialData, closeRunStream])

  const onConnect = useCallback(
    (connection: Connection) => {
      setEdges((eds) =>
        addEdge({ ...connection, style: { stroke: '#6366f1', strokeWidth: 2 } }, eds),
      )
    },
    [setEdges],
  )

  const buildWorkflowPayload = (): WorkflowDefinition | null => {
    if (!workflow) return null
    const configById = new Map(workflow.nodes.map((n) => [n.id, n.config]))
    return {
      ...workflow,
      nodes: nodes.map((n) => {
        const d = n.data as TestNodeData
        return {
          id: n.id,
          type: d.pluginType,
          label: d.label,
          position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
          config: configById.get(n.id) || {},
        }
      }),
      edges: edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
      })),
    }
  }

  const handleApiExecutorDraftChange = useCallback(
    (nodeId: string, nextDraft: ApiExecutorDraftState) => {
      setApiExecutorDrafts((prev) => ({ ...prev, [nodeId]: nextDraft }))
    },
    [],
  )

  const apiExecutorValidationIssues = useMemo(() => {
    if (!workflow) return []
    const configById = new Map(workflow.nodes.map((n) => [n.id, n.config]))
    const issues: Array<{ nodeId: string; nodeLabel: string; errors: string[] }> = []
    for (const n of nodes) {
      const d = n.data as TestNodeData
      if (d.pluginType !== 'api_executor') continue
      const draft = apiExecutorDrafts[n.id]
      const errors = draft ? draft.errors : validateApiExecutorConfig(configById.get(n.id) || {})
      if (errors.length > 0) {
        issues.push({
          nodeId: n.id,
          nodeLabel: d.label || n.id,
          errors,
        })
      }
    }
    return issues
  }, [workflow, nodes, apiExecutorDrafts])

  const hasInvalidApiExecutorConfig = apiExecutorValidationIssues.length > 0

  const apiExecutorBlockReason = useMemo(() => {
    if (apiExecutorValidationIssues.length === 0) return null
    return apiExecutorValidationIssues
      .map((issue) => `${issue.nodeLabel}：${issue.errors.join('；')}`)
      .join(' | ')
  }, [apiExecutorValidationIssues])

  const handleSave = async () => {
    if (hasInvalidApiExecutorConfig) {
      notify(`无法保存画布，请先修正环境配置错误：${apiExecutorBlockReason}`)
      return
    }
    const payload = buildWorkflowPayload()
    if (!payload) return
    setSaving(true)
    try {
      const saved = await api.saveWorkflow(payload)
      setWorkflow(saved)
      setApiExecutorDrafts({})
      notify('工作流已保存')
    } catch (err) {
      notify(`保存失败：${(err as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  const handleExportYaml = async () => {
    if (!workflow) return
    try {
      await downloadFile(`/api/workflows/${workflow.id}/export/yaml`, `${workflow.id}.yaml`)
      notify('已开始下载工作流 YAML')
    } catch (err) {
      notify(`导出 YAML 失败：${(err as Error).message}`)
    }
  }

  const handleAddNode = (plugin: PluginMeta) => {
    if (!workflow) return
    const id = `node_${plugin.type}_${Date.now().toString().slice(-4)}`
    const newNodeDef = {
      id,
      type: plugin.type,
      label: plugin.name,
      position: { x: 240 + (nodes.length % 4) * 80, y: 320 },
      config: { ...plugin.default_config },
    }
    const updatedWf: WorkflowDefinition = {
      ...workflow,
      nodes: [...workflow.nodes, newNodeDef],
    }
    setWorkflow(updatedWf)
    setNodes((prev) => [
      ...prev,
      {
        id,
        type: 'testNode',
        position: newNodeDef.position,
        data: {
          label: newNodeDef.label,
          pluginType: newNodeDef.type,
          status: 'pending',
          onOpenReview: () => setShowReviewModal(true),
        } satisfies TestNodeData,
      },
    ])
    setSelectedNodeId(id)
    setActiveTab('config')
  }

  const updateSelectedNodeConfig = (key: string, value: unknown) => {
    if (!workflow || !selectedNodeId) return
    setWorkflow({
      ...workflow,
      nodes: workflow.nodes.map((n) =>
        n.id === selectedNodeId ? { ...n, config: { ...n.config, [key]: value } } : n,
      ),
    })
  }

  const updateNodeConfigPatch = useCallback(
    (nodeId: string, patch: Record<string, unknown>) => {
      setWorkflow((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          nodes: prev.nodes.map((n) =>
            n.id === nodeId ? { ...n, config: { ...n.config, ...patch } } : n,
          ),
        }
      })
    },
    [],
  )

  const applyNodeStatesToCanvas = useCallback(
    (nodeStates: Record<string, NodeExecutionState>) => {
      setNodes((prev) =>
        prev.map((n) => {
          const st = nodeStates[n.id]
          if (!st) return n
          const verdictInfo = extractNodeVerdict(st)
          return {
            ...n,
            data: {
              ...(n.data as TestNodeData),
              status: st.status,
              verdict: verdictInfo.verdict,
              verdictSummary: verdictInfo.summary,
              durationMs: st.duration_ms,
              error: st.error,
              isMockGenerated: isNodeMockGenerated(st),
              canMockFallback:
                st.node_type === 'ai_case_generator' &&
                st.status === 'failed' &&
                extractLLMErrorKind(st.error, st.logs) !== null,
            },
          }
        }),
      )
      setEdges((prev) =>
        prev.map((e) => ({
          ...e,
          animated: Boolean(
            nodeStates[e.source]?.status === 'running' || nodeStates[e.target]?.status === 'running',
          ),
        })),
      )
    },
    [setEdges, setNodes],
  )

  const subscribeRunStream = useCallback(
    (runId: string, resetRetries = true) => {
      closeRunStream()
      streamClosedIntentionallyRef.current = false
      activeStreamRunIdRef.current = runId

      if (resetRetries) {
        reconnectAttemptRef.current = 0
        setSseAttempt(0)
        setSseStatus('connecting')
      }

      const connect = () => {
        if (streamClosedIntentionallyRef.current) return

        const es = new EventSource(`/api/runs/${runId}/stream`)
        eventSourceRef.current = es

        es.onopen = () => {
          setSseStatus('connected')
        }

        es.onmessage = (evt) => {
          if (activeStreamRunIdRef.current !== runId) return
          try {
            const msg = JSON.parse(evt.data) as { type: string; payload: Record<string, unknown> }
            if (msg.type === 'snapshot') {
              const snap = msg.payload as unknown as WorkflowRun
              setCurrentRun(snap)
              applyNodeStatesToCanvas(snap.node_states || {})
              if (snap.status === 'paused') {
                setShowReviewModal(true)
              } else if (snap.status === 'success' || snap.status === 'failed') {
                closeRunStream()
                setSseStatus('idle')
                setRunning(false)
                setActiveTab('report')
                setReportRefreshTrigger((v) => v + 1)
              }
            } else if (msg.type === 'node_update') {
              const st = msg.payload as unknown as NodeExecutionState
              const verdictInfo = extractNodeVerdict(st)
              setCurrentRun((prev) =>
                prev
                  ? {
                      ...prev,
                      node_states: { ...prev.node_states, [st.node_id]: st },
                      paused_node_id:
                        st.status === 'paused_for_review' ? st.node_id : prev.paused_node_id,
                    }
                  : prev,
              )
              setNodes((prev) =>
                prev.map((n) =>
                  n.id === st.node_id
                    ? {
                        ...n,
                        data: {
                          ...(n.data as TestNodeData),
                          status: st.status,
                          verdict: verdictInfo.verdict,
                          verdictSummary: verdictInfo.summary,
                          durationMs: st.duration_ms,
                          error: st.error,
                          isMockGenerated: isNodeMockGenerated(st),
                          canMockFallback:
                            st.node_type === 'ai_case_generator' &&
                            st.status === 'failed' &&
                            extractLLMErrorKind(st.error, st.logs) !== null,
                        },
                      }
                    : n,
                ),
              )
            } else if (msg.type === 'node_log') {
              setLogs((prev) => [
                ...prev,
                { nodeId: String(msg.payload.node_id), message: String(msg.payload.message) },
              ])
            } else if (msg.type === 'run_paused') {
              setShowReviewModal(true)
              notify(
                mainModeRef.current === 'api'
                  ? '工作流已暂停，请完成人工审核'
                  : '接口自动化工作流已暂停，等待人工审核（可切至「接口自动化」处理）',
              )
            } else if (msg.type === 'run_finished') {
              closeRunStream()
              setSseStatus('idle')
              setRunning(false)
              setActiveTab('report')
              api
                .getRun(runId)
                .then((finalRun) => {
                  if (activeStreamRunIdRef.current !== runId) return
                  setCurrentRun(finalRun)
                  applyNodeStatesToCanvas(finalRun.node_states || {})
                  const finalVerdict = resolveRunVerdict(finalRun)
                  if (finalVerdict === 'block') {
                    notify('工作流执行完成：质量门禁拦截')
                  } else if (finalVerdict === 'no_cases') {
                    notify('工作流执行完成：未执行任何接口用例')
                  } else if (finalVerdict === 'pass') {
                    notify('工作流执行完成：测试全部通过')
                  } else {
                    notify(finalRun.status === 'failed' ? '工作流执行失败' : '工作流执行完成')
                  }
                })
                .catch(() => {
                  notify('工作流执行完成')
                })
                .finally(() => {
                  setReportRefreshTrigger((v) => v + 1)
                })
            }
          } catch {
            // Ignore keepalive or malformed frame
          }
        }

        es.onerror = () => {
          es.close()
          if (streamClosedIntentionallyRef.current) return

          const nextAttempt = reconnectAttemptRef.current + 1
          reconnectAttemptRef.current = nextAttempt

          if (nextAttempt <= MAX_SSE_RETRIES) {
            const delayMs = Math.min(1000 * 2 ** (nextAttempt - 1), 16000)
            setSseAttempt(nextAttempt)
            setSseStatus('reconnecting')
            reconnectTimerRef.current = setTimeout(() => {
              connect()
            }, delayMs)
          } else {
            setSseStatus('disconnected')
            notify('实时事件流连接已断开，可点击重连或刷新状态')
            // Best-effort sync in case run completed while disconnected
            api
              .getRun(runId)
              .then((latest) => {
                if (activeStreamRunIdRef.current !== runId) return
                setCurrentRun(latest)
                applyNodeStatesToCanvas(latest.node_states || {})
                if (latest.status === 'success' || latest.status === 'failed') {
                  setRunning(false)
                  setSseStatus('idle')
                  setReportRefreshTrigger((v) => v + 1)
                }
              })
              .catch(() => {
                // Keep disconnected state so user can manually reconnect
              })
          }
        }
      }

      connect()
    },
    [applyNodeStatesToCanvas, closeRunStream, notify, setNodes],
  )

  const handleManualReconnect = () => {
    const runId = activeStreamRunIdRef.current || currentRun?.run_id
    if (!runId) return
    subscribeRunStream(runId, true)
  }

  const handleRun = async (options?: { forceMockLlm?: boolean; targetWorkflowId?: string }) => {
    const forceMockLlm = Boolean(options?.forceMockLlm)
    const isOtherWorkflow = Boolean(
      options?.targetWorkflowId && workflow && options.targetWorkflowId !== workflow.id,
    )
    if (!isOtherWorkflow && hasInvalidApiExecutorConfig) {
      notify(`无法运行工作流，请先修正环境配置错误：${apiExecutorBlockReason}`)
      return
    }
    if (running) return

    setRunning(true)
    setLogs([])
    setActiveTab('logs')
    try {
      let workflowIdToRun = options?.targetWorkflowId
      if (!isOtherWorkflow) {
        const payload = buildWorkflowPayload()
        if (!payload) {
          setRunning(false)
          return
        }
        const saved = await api.saveWorkflow(payload)
        setWorkflow(saved)
        setApiExecutorDrafts({})
        syncCanvasFromWorkflow(saved)
        workflowIdToRun = saved.id
      }
      if (!workflowIdToRun) {
        setRunning(false)
        return
      }
      const run = await api.runWorkflow(workflowIdToRun, llmConfig, { forceMockLlm })
      setCurrentRun(run)
      setReportRefreshTrigger((v) => v + 1)
      if (forceMockLlm) {
        notify(
          isOtherWorkflow
            ? '已改用 Mock 生成重跑该工作流（使用最新保存配置，不修改模型配置）'
            : '已改用 Mock 生成重跑工作流（使用当前画布最新配置，不修改模型配置）',
        )
      }
      subscribeRunStream(run.run_id, true)
    } catch (err) {
      setRunning(false)
      setSseStatus('idle')
      notify(`运行失败：${redactSensitiveText((err as Error).message, [llmConfig.api_key])}`)
    }
  }

  const handleResumeReview = async (approved: boolean, editedCases: TestCaseItem[], comment: string) => {
    if (!currentRun) return
    const resumed = await api.resumeRun(currentRun.run_id, {
      approved,
      edited_data: { test_cases: editedCases },
      comment,
    })
    setCurrentRun(resumed)
    applyNodeStatesToCanvas(resumed.node_states || {})
    setShowReviewModal(false)
    setReportRefreshTrigger((v) => v + 1)
    notify(approved ? '已批准，继续执行后续节点...' : '已拒绝并终止工作流')
  }

  const selectedNodeDef = useMemo(
    () => workflow?.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [workflow, selectedNodeId],
  )

  const selectedNodeState = useMemo(
    () => (selectedNodeId ? currentRun?.node_states?.[selectedNodeId] ?? null : null),
    [currentRun, selectedNodeId],
  )

  const requirementTargetUrl = useMemo(() => {
    const reqNode = workflow?.nodes.find((n) => n.type === 'requirement_input')
    const raw = reqNode?.config?.target_url
    return typeof raw === 'string' ? raw : ''
  }, [workflow])

  const selectedNodeScreenshots = useMemo(() => {
    if (!selectedNodeId || !currentRun?.node_states?.[selectedNodeId]) return []
    const st = currentRun.node_states[selectedNodeId]
    return extractScreenshotsFromOutput(st.node_id, st.label || st.node_id, st.output)
  }, [currentRun, selectedNodeId])

  const pausedState = useMemo(() => {
    if (!currentRun) return null
    return Object.values(currentRun.node_states).find((s) => s.status === 'paused_for_review') ?? null
  }, [currentRun])

  const currentRunVerdict = useMemo(() => resolveRunVerdict(currentRun), [currentRun])

  const currentRunIsMock = useMemo(() => isRunMockGenerated(currentRun), [currentRun])

  const currentRunFailedAiGen = useMemo(
    () => extractFailedAiGenNodes(currentRun),
    [currentRun],
  )

  const currentRunCanMockFallback = useMemo(
    () => currentRunFailedAiGen.some((item) => item.canMockFallback),
    [currentRunFailedAiGen],
  )

  const selectedNodeLlmErrorKind = useMemo(() => {
    if (selectedNodeDef?.type !== 'ai_case_generator' || selectedNodeState?.status !== 'failed') {
      return null
    }
    return extractLLMErrorKind(selectedNodeState.error, selectedNodeState.logs)
  }, [selectedNodeDef, selectedNodeState])

  const selectedNodeLlmKindLabel = formatLLMErrorKind(selectedNodeLlmErrorKind)

  const hasPendingApiReview = Boolean(pausedState?.output)

  const renderSseStatusBadge = () => {
    if (sseStatus === 'idle') return null
    if (sseStatus === 'connected') {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] text-emerald-300">
          <Wifi className="h-3 w-3" />
          实时流已连接
        </span>
      )
    }
    if (sseStatus === 'connecting') {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 text-[11px] text-sky-300">
          <Loader2 className="h-3 w-3 animate-spin" />
          实时流连接中...
        </span>
      )
    }
    if (sseStatus === 'reconnecting') {
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-[11px] text-amber-200">
          <Loader2 className="h-3 w-3 animate-spin" />
          连接断开，重连中 ({sseAttempt}/{MAX_SSE_RETRIES})
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/40 bg-rose-500/15 px-2.5 py-0.5 text-[11px] text-rose-200">
        <WifiOff className="h-3 w-3" />
        实时流已断开
        <button
          type="button"
          onClick={handleManualReconnect}
          className="ml-1 rounded bg-rose-500/30 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-rose-500/50"
        >
          重连
        </button>
      </span>
    )
  }

  const handleSwitchMode = useCallback((mode: 'functional' | 'api') => {
    setMainMode(mode)
    if (mode === 'api') {
      setApiViewMounted(true)
    }
  }, [])

  const rightPanelWidthClass =
    activeTab === 'report'
      ? panelExpanded
        ? 'w-[760px] max-w-[65vw]'
        : 'w-[480px] xl:w-[540px]'
      : 'w-96'

  return (
    <div className="relative flex h-screen flex-col bg-slate-950 text-slate-100">
      {/* Top bar */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/90 px-4">
        <div className="flex min-w-0 items-center gap-4">
          <div className="flex shrink-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-500 text-white">
              {mainMode === 'functional' ? (
                <ClipboardCheck className="h-4 w-4" />
              ) : (
                <Workflow className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold tracking-tight">TestFlow Studio</span>
                {mainMode === 'api' && renderSseStatusBadge()}
              </div>
              <div className="truncate text-[11px] text-slate-400">
                {mainMode === 'functional'
                  ? '功能测试工作台（需求拆解 · 用例审核 · 执行记录 · 缺陷草稿）'
                  : initialLoading
                    ? '加载工作流中...'
                    : workflow?.name || '未找到工作流'}
              </div>
            </div>
          </div>

          {/* Top-level Task Switch Tabs */}
          <div
            role="tablist"
            aria-label="主工作区切换"
            className="flex shrink-0 items-center rounded-xl border border-slate-800 bg-slate-950/80 p-1"
          >
            <button
              id="main-tab-functional"
              type="button"
              role="tab"
              aria-selected={mainMode === 'functional'}
              aria-controls="main-panel-functional"
              onClick={() => handleSwitchMode('functional')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                mainMode === 'functional'
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
              }`}
            >
              <ClipboardCheck className="h-3.5 w-3.5" />
              功能测试
            </button>
            <button
              id="main-tab-api"
              type="button"
              role="tab"
              aria-selected={mainMode === 'api'}
              aria-controls="main-panel-api"
              onClick={() => handleSwitchMode('api')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                mainMode === 'api'
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
              }`}
            >
              <Workflow className="h-3.5 w-3.5" />
              接口自动化
              {mainMode !== 'api' && hasPendingApiReview ? (
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-amber-400/50 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
                  title="接口工作流等待人工审核"
                >
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
                  待审核
                </span>
              ) : mainMode !== 'api' && running ? (
                <span
                  className="h-2 w-2 animate-pulse rounded-full bg-emerald-400"
                  title="接口工作流运行中"
                />
              ) : null}
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {mainMode === 'api' && (
            <button
              type="button"
              onClick={() => setShowImportModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-400" />
              导入用例
            </button>
          )}

          <button
            type="button"
            onClick={handleToggleTheme}
            aria-pressed={theme === 'light'}
            aria-label={
              theme === 'dark'
                ? '当前深色主题，点击切换为白色主题'
                : '当前白色主题，点击切换为深色主题'
            }
            title={theme === 'dark' ? '切换为白色主题' : '切换为深色主题'}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
          >
            {theme === 'dark' ? (
              <>
                <Sun className="h-3.5 w-3.5 text-amber-400" />
                <span>白色</span>
              </>
            ) : (
              <>
                <Moon className="h-3.5 w-3.5 text-indigo-400" />
                <span>深色</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => setShowSettings(true)}
            title={
              llmConfig.mock_mode
                ? '已显式开启本地 Mock 演示模式（保证不发送外部请求）'
                : llmConfig.api_key.trim()
                  ? `已配置 API Key，将调用云端模型 ${llmConfig.model}`
                  : 'API Key 留空：可能使用服务端环境变量密钥并发送外部请求，或返回鉴权错误；仅开启 Mock 开关才保证纯本地运行'
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
          >
            <KeyRound className="h-3.5 w-3.5 text-indigo-400" />
            {llmConfig.mock_mode
              ? 'DeepSeek (Mock 模式)'
              : llmConfig.api_key.trim()
                ? `DeepSeek (${llmConfig.model})`
                : 'DeepSeek (未填 Key)'}
          </button>

          {mainMode === 'api' && (
            <>
              <button
                type="button"
                onClick={() => void handleExportYaml()}
                disabled={!workflow}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                导出 YAML
              </button>

              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving || !workflow || hasInvalidApiExecutorConfig}
                title={
                  apiExecutorBlockReason ? `已阻止保存画布：${apiExecutorBlockReason}` : undefined
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? '保存中' : '保存画布'}
              </button>

              <button
                type="button"
                onClick={() => void handleRun()}
                disabled={running || !workflow || hasInvalidApiExecutorConfig}
                title={
                  apiExecutorBlockReason ? `已阻止运行工作流：${apiExecutorBlockReason}` : undefined
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                {running ? '执行中...' : '运行测试工作流'}
              </button>
            </>
          )}
        </div>
      </header>

      {/* Functional Testing Workspace (Default View, kept mounted across tab switches) */}
      <div
        id="main-panel-functional"
        role="tabpanel"
        aria-labelledby="main-tab-functional"
        className={mainMode === 'functional' ? 'flex min-h-0 flex-1' : 'hidden'}
      >
        <FunctionalWorkspace
          llmConfig={llmConfig}
          onOpenSettings={() => setShowSettings(true)}
          onNotify={notify}
        />
      </div>

      {/* API Automation DAG Workspace (Mounted on first visit, then kept mounted so canvas/SSE state is preserved) */}
      {apiViewMounted && (
        <div
          id="main-panel-api"
          role="tabpanel"
          aria-labelledby="main-tab-api"
          className={mainMode === 'api' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
        >
          {/* Initial Load Error Banner */}
          {initialError && (
            <div className="flex items-center justify-between gap-3 border-b border-rose-500/40 bg-rose-950/60 px-4 py-2 text-xs text-rose-200">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>{initialError}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadInitialData()}
                className="inline-flex items-center gap-1 rounded-md border border-rose-400/40 bg-rose-900/50 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-rose-800/60"
              >
                <RefreshCw className="h-3 w-3" /> 重试加载
              </button>
            </div>
          )}

          {/* Environment Config Validation Blocker Banner */}
          {hasInvalidApiExecutorConfig && apiExecutorBlockReason && (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 border-b border-rose-500/40 bg-rose-950/60 px-4 py-2 text-xs text-rose-200"
            >
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                <span className="truncate" title={apiExecutorBlockReason}>
                  已阻止保存与运行 — 环境配置存在错误：{apiExecutorBlockReason}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  const first = apiExecutorValidationIssues[0]
                  if (first) {
                    setSelectedNodeId(first.nodeId)
                    setActiveTab('config')
                  }
                }}
                className="shrink-0 rounded-md border border-rose-400/40 bg-rose-900/50 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-rose-800/60"
              >
                前往修正
              </button>
            </div>
          )}

          {/* Main 3-column workspace */}
          <div className="flex min-h-0 flex-1">
        {/* Left: Node Palette */}
        <aside className="w-60 shrink-0 overflow-y-auto border-r border-slate-800 bg-slate-900/50 p-3">
          <div className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
            测试节点库（点击添加）
          </div>
          {initialLoading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-slate-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
              正在加载节点库...
            </div>
          ) : plugins.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-slate-950/40 p-3 text-xs text-slate-500">
              暂无可用测试节点插件
            </div>
          ) : (
            <div className="space-y-2">
              {plugins.map((p) => (
                <button
                  key={p.type}
                  type="button"
                  onClick={() => handleAddNode(p)}
                  disabled={!workflow}
                  className="group w-full rounded-xl border border-slate-800 bg-slate-900 p-2.5 text-left transition hover:border-indigo-500/60 hover:bg-slate-800/80 disabled:opacity-50"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-100">{p.name}</span>
                    <PlusCircle className="h-3.5 w-3.5 text-slate-500 group-hover:text-indigo-400" />
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-slate-400">
                    {p.description}
                  </p>
                </button>
              ))}
            </div>
          )}
        </aside>

        {/* Center: React Flow DAG Canvas */}
        <main className="relative flex-1 bg-slate-950">
          {currentRun && (
            <div className="pointer-events-auto absolute left-3 top-3 z-10 flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/90 px-3 py-1.5 text-[11px] shadow-lg backdrop-blur-sm">
              <span className="font-mono font-semibold text-slate-200">
                Run {currentRun.run_id.slice(0, 12)}
              </span>
              <span
                title="工作流执行状态"
                className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${executionStatusBadgeClass(
                  currentRun.status,
                  currentRunVerdict,
                )}`}
              >
                执行状态：{executionStatusLabel(currentRun.status)}
              </span>
              {currentRunVerdict && (
                <span
                  title="测试结论"
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${verdictBadgeClass(
                    currentRunVerdict,
                  )}`}
                >
                  测试结论：{verdictLabel(currentRunVerdict)}
                </span>
              )}
              {currentRunIsMock && (
                <span
                  title="本次运行使用本地 Mock 模式生成测试用例（未调用云端模型）"
                  className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200"
                >
                  Mock 生成
                </span>
              )}
            </div>
          )}
          {initialLoading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
              正在加载工作流画布...
            </div>
          ) : !workflow ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-slate-500">
              <div>未加载到工作流定义</div>
              <button
                type="button"
                onClick={() => void loadInitialData()}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-slate-200 hover:bg-slate-700"
              >
                重新加载
              </button>
            </div>
          ) : (
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onNodeClick={(_, node) => {
                setSelectedNodeId(node.id)
                setActiveTab('config')
              }}
              fitView
            >
              <Background color={theme === 'light' ? '#cbd5e1' : '#1e293b'} gap={20} />
              <Controls />
              <MiniMap
                nodeColor={theme === 'light' ? '#4f46e5' : '#6366f1'}
                maskColor={
                  theme === 'light' ? 'rgba(241, 245, 249, 0.72)' : 'rgba(2, 6, 23, 0.7)'
                }
              />
            </ReactFlow>
          )}
        </main>

        {/* Right: Inspector / Logs / Run History & Report */}
        <aside
          className={`flex shrink-0 flex-col border-l border-slate-800 bg-slate-900/60 transition-[width] duration-200 ${rightPanelWidthClass}`}
        >
          <div className="flex items-center border-b border-slate-800 text-xs">
            <div className="grid flex-1 grid-cols-3" role="tablist" aria-label="右侧面板切换">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'config'}
                onClick={() => setActiveTab('config')}
                className={`flex items-center justify-center gap-1.5 py-2.5 font-medium ${
                  activeTab === 'config'
                    ? 'border-b-2 border-indigo-400 text-indigo-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FileCode2 className="h-3.5 w-3.5" /> 节点配置
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'logs'}
                onClick={() => setActiveTab('logs')}
                className={`flex items-center justify-center gap-1.5 py-2.5 font-medium ${
                  activeTab === 'logs'
                    ? 'border-b-2 border-indigo-400 text-indigo-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Terminal className="h-3.5 w-3.5" /> 日志 ({logs.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'report'}
                onClick={() => setActiveTab('report')}
                className={`flex items-center justify-center gap-1.5 py-2.5 font-medium ${
                  activeTab === 'report'
                    ? 'border-b-2 border-indigo-400 text-indigo-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Activity className="h-3.5 w-3.5" /> 历史与报告
              </button>
            </div>
            {activeTab === 'report' && (
              <button
                type="button"
                onClick={() => setPanelExpanded((v) => !v)}
                className="mx-2 rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                title={panelExpanded ? '收起报告面板' : '加宽报告面板'}
                aria-label={panelExpanded ? '收起报告面板' : '加宽报告面板'}
              >
                {panelExpanded ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-4 text-xs">
            {activeTab === 'config' &&
              (selectedNodeDef ? (
                <div className="space-y-3.5">
                  <div>
                    <div className="text-sm font-semibold text-slate-100">
                      {selectedNodeDef.label}
                    </div>
                    <div className="font-mono text-[11px] text-slate-400">
                      ID: {selectedNodeDef.id} · Type: {selectedNodeDef.type}
                    </div>
                  </div>

                  {/* Node Execution Failure Diagnosis Panel */}
                  {selectedNodeState?.status === 'failed' && (
                    <div
                      role="alert"
                      className="space-y-2 rounded-xl border border-rose-500/50 bg-rose-950/35 p-3 text-rose-100"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex flex-wrap items-center gap-1.5 font-semibold text-rose-100">
                          <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                          <span>
                            {selectedNodeLlmErrorKind ? 'AI 用例生成失败诊断' : '节点执行失败'}
                          </span>
                          {selectedNodeLlmKindLabel && (
                            <span className="rounded border border-rose-500/45 bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-medium text-rose-200">
                              {selectedNodeLlmKindLabel}
                            </span>
                          )}
                        </div>
                        {typeof selectedNodeState.duration_ms === 'number' && (
                          <span className="font-mono text-[10px] text-rose-300">
                            {selectedNodeState.duration_ms} ms
                          </span>
                        )}
                      </div>
                      <div className="whitespace-pre-wrap break-words rounded-lg border border-rose-500/30 bg-slate-950/70 p-2.5 text-[11px] leading-relaxed text-rose-200">
                        {redactSensitiveText(
                          selectedNodeState.error || '节点执行失败（未返回详细诊断信息）',
                          [llmConfig.api_key],
                        )}
                      </div>
                      {selectedNodeLlmErrorKind && (
                        <>
                          <div className="text-[11px] leading-relaxed text-rose-200/90">
                            未自动降级为 Mock；可检查模型配置，或手动改用 Mock 生成重跑。注意：重跑将保存并使用当前画布最新配置执行（不会修改已保存的模型配置）。
                          </div>
                          <div className="flex flex-wrap items-center gap-2 pt-0.5">
                            <button
                              type="button"
                              disabled={running || hasInvalidApiExecutorConfig}
                              onClick={() => void handleRun({ forceMockLlm: true })}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {running ? (
                                <>
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  正在重跑...
                                </>
                              ) : (
                                <>
                                  <RotateCcw className="h-3.5 w-3.5" />
                                  改用 Mock 生成重跑
                                </>
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => setShowSettings(true)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                            >
                              <KeyRound className="h-3.5 w-3.5 text-indigo-400" />
                              检查模型配置
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {/* Mock Generation Label for AI Case Generator Node */}
                  {selectedNodeState &&
                    selectedNodeState.status !== 'failed' &&
                    selectedNodeDef.type === 'ai_case_generator' &&
                    isNodeMockGenerated(selectedNodeState) && (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                        <span>
                          本次节点输出由本地 Mock 模式生成（未调用云端大模型）。
                        </span>
                      </div>
                    )}

                  {(selectedNodeDef.type === 'requirement_input' ||
                    'prd_text' in selectedNodeDef.config) && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-950/25 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
                      <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                      <span>{PRIVACY_REMINDER}</span>
                    </div>
                  )}

                  {selectedNodeDef.type === 'ai_bug_triage' && (
                    <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-[11px] leading-relaxed text-slate-300">
                      门禁规则：无上游异常、至少执行 1 条接口用例、接口失败数为 0 且 UI 冒烟通过，全部满足方可放行（PASS），否则拦截（BLOCK）。
                    </div>
                  )}

                  {selectedNodeDef.type === 'api_executor' && (
                    <ApiExecutorConfigPanel
                      nodeId={selectedNodeDef.id}
                      config={selectedNodeDef.config}
                      draft={apiExecutorDrafts[selectedNodeDef.id]}
                      fallbackTargetUrl={requirementTargetUrl}
                      onDraftChange={handleApiExecutorDraftChange}
                      onUpdateConfig={(patch) => updateNodeConfigPatch(selectedNodeDef.id, patch)}
                      onNotify={notify}
                    />
                  )}

                  {Object.entries(selectedNodeDef.config)
                    .filter(([k]) => {
                      if (selectedNodeDef.type === 'ai_bug_triage' && k === 'pass_rate_threshold') {
                        return false
                      }
                      if (
                        selectedNodeDef.type === 'api_executor' &&
                        (k === 'environments' || k === 'active_environment')
                      ) {
                        return false
                      }
                      return true
                    })
                    .map(([k, v]) => {
                    const fieldId = `node-config-${selectedNodeDef.id}-${k}`
                    return (
                    <div key={k}>
                      <label htmlFor={fieldId} className="mb-1 block font-mono text-[11px] text-slate-400">{k}</label>
                      {typeof v === 'boolean' ? (
                        <input
                          id={fieldId}
                          type="checkbox"
                          checked={v}
                          onChange={(e) => updateSelectedNodeConfig(k, e.target.checked)}
                          className="h-4 w-4 accent-indigo-500"
                        />
                      ) : typeof v === 'number' ? (
                        <input
                          id={fieldId}
                          type="number"
                          value={v}
                          onChange={(e) => updateSelectedNodeConfig(k, Number(e.target.value))}
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100 focus:border-indigo-500 focus:outline-none"
                        />
                      ) : String(v).includes('\n') || k === 'prd_text' || k === 'instruction' ? (
                        <textarea
                          id={fieldId}
                          rows={5}
                          value={String(v)}
                          onChange={(e) => updateSelectedNodeConfig(k, e.target.value)}
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 leading-relaxed text-slate-100 focus:border-indigo-500 focus:outline-none"
                        />
                      ) : (
                        <input
                          id={fieldId}
                          value={String(v)}
                          onChange={(e) => updateSelectedNodeConfig(k, e.target.value)}
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100 focus:border-indigo-500 focus:outline-none"
                        />
                      )}
                    </div>
                    )
                  })}

                  {selectedNodeScreenshots.length > 0 && (
                    <div className="space-y-2 border-t border-slate-800 pt-3">
                      <div className="font-semibold text-slate-300">节点截图产物（点击放大）</div>
                      <div className="space-y-2">
                        {selectedNodeScreenshots.map((art) => (
                          <button
                            key={art.url}
                            type="button"
                            onClick={() => setLightboxArtifact(art)}
                            className="group block w-full overflow-hidden rounded-lg border border-slate-700 bg-slate-950 text-left hover:border-indigo-400"
                          >
                            <img
                              src={art.url}
                              alt={art.label}
                              className="max-h-40 w-full object-cover"
                            />
                            <div className="flex items-center justify-between bg-slate-900/90 px-2.5 py-1.5 text-[11px] text-slate-300">
                              <span className="truncate">{art.label}</span>
                              <Maximize2 className="h-3 w-3 shrink-0 text-slate-400 group-hover:text-indigo-300" />
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-slate-500">点击画布中的节点以编辑参数</div>
              ))}

            {activeTab === 'logs' && (
              <div className="space-y-2">
                {sseStatus !== 'idle' && (
                  <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-2">
                    <span className="text-[11px] text-slate-400">事件流状态</span>
                    {renderSseStatusBadge()}
                  </div>
                )}

                {!running && currentRunFailedAiGen.length > 0 && (
                  <div
                    role="alert"
                    className="space-y-2 rounded-xl border border-rose-500/50 bg-rose-950/35 p-3 text-rose-100"
                  >
                    <div className="flex items-center gap-1.5 font-semibold text-rose-100">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                      <span>
                        {currentRunCanMockFallback ? 'AI 用例生成失败诊断' : 'AI 用例生成节点执行失败'}
                      </span>
                    </div>
                    {currentRunFailedAiGen.map((item) => {
                      const itemKindLabel = formatLLMErrorKind(item.llmErrorKind)
                      return (
                        <div
                          key={item.nodeId}
                          className="space-y-1 rounded-lg border border-rose-500/30 bg-slate-950/70 p-2 text-[11px] leading-relaxed text-rose-200"
                        >
                          {itemKindLabel && (
                            <span className="inline-block rounded border border-rose-500/45 bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-medium text-rose-200">
                              {itemKindLabel}
                            </span>
                          )}
                          <div className="whitespace-pre-wrap break-words">{item.diagnosis}</div>
                        </div>
                      )
                    })}
                    {currentRunCanMockFallback && (
                      <>
                        <div className="text-[11px] leading-relaxed text-rose-200/90">
                          未自动降级为 Mock；点击「改用 Mock 生成重跑」将保存并使用当前画布最新配置执行（不修改已保存的模型配置）。
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={running || hasInvalidApiExecutorConfig}
                            onClick={() => void handleRun({ forceMockLlm: true })}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            改用 Mock 生成重跑
                          </button>
                          <button
                            type="button"
                            onClick={() => setShowSettings(true)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                          >
                            <KeyRound className="h-3.5 w-3.5 text-indigo-400" />
                            检查模型配置
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}

                <div className="space-y-1.5 font-mono text-[11px]">
                  {logs.length === 0 ? (
                    <div className="py-4 text-slate-500">
                      点击右上角「运行测试工作流」查看实时流式执行日志
                    </div>
                  ) : (
                    logs.map((item, idx) => (
                      <div key={idx} className="rounded bg-slate-950/70 px-2.5 py-1.5 text-slate-300">
                        <span className="mr-2 text-indigo-400">[{item.nodeId}]</span>
                        <span>{item.message}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {activeTab === 'report' && (
              <RunReportPanel
                workflowId={workflow?.id}
                activeRun={currentRun}
                refreshTrigger={reportRefreshTrigger}
                running={running}
                onRerunWithMock={(targetWfId) =>
                  handleRun({ forceMockLlm: true, targetWorkflowId: targetWfId })
                }
                onOpenSettings={() => setShowSettings(true)}
                onPreviewScreenshot={(art) => setLightboxArtifact(art)}
                onNotify={notify}
              />
            )}
          </div>
        </aside>
          </div>
        </div>
      )}

      {toast && (
        <div className="pointer-events-none fixed bottom-5 left-1/2 z-40 -translate-x-1/2 rounded-full border border-indigo-500/40 bg-slate-900/95 px-4 py-1.5 text-xs text-indigo-200 shadow-lg">
          {toast}
        </div>
      )}

      {showSettings && (
        <SettingsModal
          config={llmConfig}
          onSave={(cfg) => {
            setLlmConfig(cfg)
            notify('DeepSeek 模型配置已更新')
          }}
          onClose={() => setShowSettings(false)}
        />
      )}

      {mainMode === 'api' && showImportModal && (
        <ImportCasesModal
          onClose={() => setShowImportModal(false)}
        />
      )}

      {mainMode === 'api' && showReviewModal && pausedState?.output && (
        <ReviewModal
          instruction={String(pausedState.output.instruction || '请审核测试用例')}
          targetUrl={String(pausedState.output.target_url || '')}
          initialCases={(pausedState.output.test_cases as TestCaseItem[]) || []}
          isMockGenerated={isOutputMockGenerated(pausedState.output) || currentRunIsMock}
          onSubmit={handleResumeReview}
          onClose={() => setShowReviewModal(false)}
        />
      )}

      <ScreenshotLightbox
        artifact={lightboxArtifact}
        onClose={() => setLightboxArtifact(null)}
      />
    </div>
  )
}
