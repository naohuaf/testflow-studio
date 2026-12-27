export type NodeStatus =
  | 'pending'
  | 'running'
  | 'paused_for_review'
  | 'success'
  | 'failed'
  | 'skipped'

export type RunStatus = 'pending' | 'running' | 'paused' | 'success' | 'failed'

export type RunVerdict = 'pass' | 'block' | 'no_cases'

export type ApiExecutorVerdict = 'pass' | 'fail' | 'no_cases'

export type NodeVerdict = 'pass' | 'block' | 'fail' | 'no_cases'

export type AssertionOp = 'exists' | 'type' | 'equals' | 'contains'

export type AssertionValueType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null'

export type ExtractSource = 'json' | 'header'

export interface CaseExtractRule {
  var: string
  source: ExtractSource
  path: string
}

export type ApiExecutionCaseStatus = 'passed' | 'failed' | 'skipped'

export interface ApiExecutorEnvironment {
  name: string
  base_url: string
  headers: Record<string, string>
}

export interface ApiExecutorCredentialStatus {
  saved: boolean
  storage: CredentialStorageBackend
}

export interface CaseAssertion {
  path: string
  op: AssertionOp
  expected?: unknown
}

export interface AssertionResult {
  path: string
  op: AssertionOp | string
  expected?: unknown
  actual: unknown
  passed: boolean
  message: string
}

export interface RequestEvidence {
  method: string
  url: string
  headers?: Record<string, unknown> | null
  payload?: unknown
}

export interface ResponseEvidence {
  status: number | null
  headers?: Record<string, unknown> | null
  body?: unknown
}

export type FailureCategory =
  | '数据问题'
  | '产品问题'
  | '脚本问题'
  | '环境问题'
  | '未知问题'

export type FailureCategoryValue = FailureCategory | (string & {})

export interface ApiExecutionCaseResult {
  id: string | null
  title: string | null
  scenario?: string
  method: string
  url: string
  expected_status: number
  actual_status: number | null
  passed: boolean
  status?: ApiExecutionCaseStatus
  duration_ms: number
  response_snippet?: string
  error?: string | null
  failure_category?: FailureCategoryValue | null
  failure_diagnosis?: string | null
  failure_suggestion?: string | null
  healing_events?: AutomationHealingEvent[] | null
  repair_events?: AutomationHealingEvent[] | null
  assertions?: AssertionResult[]
  extracted_vars?: Record<string, unknown>
  request_evidence?: RequestEvidence | null
  response_evidence?: ResponseEvidence | null
  curl?: string | null
  is_mock?: boolean
  used_mock?: boolean
  mock?: boolean
  source?: string
  generation_mode?: string
  mode?: string
}

export interface ApiExecutorOutput {
  total: number
  passed: number
  failed: number
  skipped?: number
  pass_rate: number | null
  verdict?: ApiExecutorVerdict
  environment?: ApiExecutorEnvironment | null
  results: ApiExecutionCaseResult[]
}

export interface BugTriageOutput {
  gate_status: 'PASS' | 'BLOCK' | string
  gate_reason?: string | null
  upstream_issues?: Array<Record<string, unknown>>
  pass_rate: number | null
  total_cases?: number
  failed_count?: number
  ui_passed?: boolean
  ui_screenshot_url?: string | null
  ui_console_errors?: string[]
  exposure_count?: number
  exposure_findings?: Array<Record<string, unknown>>
  bug_reports?: Array<Record<string, unknown>>
}

export type SseConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'

export interface LLMConfig {
  provider: string
  base_url: string
  api_key: string
  model: string
  mock_mode: boolean
}

export type LLMErrorKind =
  | 'auth'
  | 'balance'
  | 'not_found'
  | 'rate_limit'
  | 'server'
  | 'timeout'
  | 'network'
  | 'invalid_json'
  | 'invalid_structure'
  | 'credential_echo'
  | 'mock'
  | 'ok'
  | string

export interface LLMTestConnectionResult {
  ok: boolean
  kind: LLMErrorKind | null
  status: number | null
  message_zh: string
  model: string
  latency_ms: number | null
  model_migrated_from?: string | null
}

export interface PluginMeta {
  type: string
  name: string
  category: string
  description: string
  default_config: Record<string, unknown>
}

export interface WorkflowNodeDef {
  id: string
  type: string
  label: string
  position: { x: number; y: number }
  config: Record<string, unknown>
}

export interface WorkflowEdgeDef {
  id: string
  source: string
  target: string
}

export interface WorkflowDefinition {
  id: string
  name: string
  description: string
  nodes: WorkflowNodeDef[]
  edges: WorkflowEdgeDef[]
  updated_at?: string
}

export interface TestCaseItem {
  id: string
  title: string
  priority: string
  category: string
  scenario?: string
  method: string
  path: string
  payload: unknown | null
  headers?: Record<string, unknown> | null
  assertions?: CaseAssertion[]
  extract?: CaseExtractRule[]
  expected_status: number
  assertion_hint: string
  enabled: boolean
  preconditions?: string
  steps?: string | string[]
  expected?: string
  is_mock?: boolean
  used_mock?: boolean
  mock?: boolean
  source?: string
  generation_mode?: string
  mode?: string
}

export interface ImportedCaseItem {
  id: string
  title: string
  category: string
  priority: string
  preconditions?: string | null
  steps?: string | string[] | null
  expected?: string | null
  method?: string | null
  path?: string | null
  expected_status?: number | null
  enabled?: boolean
}

export interface CaseImportResponse {
  cases: ImportedCaseItem[]
  count: number
}

export interface NodeExecutionState {
  node_id: string
  node_type: string
  label: string
  status: NodeStatus
  started_at?: string | null
  finished_at?: string | null
  duration_ms?: number | null
  output?: Record<string, unknown> | null
  error?: string | null
  logs: string[]
}

export interface WorkflowRun {
  run_id: string
  workflow_id: string
  workflow_name: string
  status: RunStatus
  verdict?: RunVerdict | null
  created_at: string
  finished_at?: string | null
  paused_node_id?: string | null
  force_mock_llm?: boolean
  used_mock?: boolean
  node_states: Record<string, NodeExecutionState>
  context: Record<string, unknown>
}

export interface RunReportNodeCounts {
  total: number
  success: number
  failed: number
  skipped: number
  paused: number
  running: number
  pending: number
}

export interface RunReportCaseStats {
  total: number
  passed: number
  failed: number
  pass_rate: number | null
}

export interface RunReportNodeDetail {
  node_id: string
  label?: string | null
  status: string
  duration_ms?: number | null
}

export interface RunReportPrevious {
  run_id: string
  pass_rate: number | null
  pass_rate_delta: number | null
}

export interface RunReport {
  run_id: string
  workflow_id: string
  status: string
  verdict?: RunVerdict | null
  created_at: string
  finished_at?: string | null
  duration_ms: number | null
  nodes: RunReportNodeCounts
  cases: RunReportCaseStats
  node_details: RunReportNodeDetail[]
  previous: RunReportPrevious | null
}

export interface DefectDraft {
  title: string
  priority: string
  labels: string[]
  description_jira: string
}

export interface ScreenshotArtifact {
  url: string
  label: string
  nodeId: string
}

// === Functional Testing Mainline (Round 2 / 3 Frozen Contract) ===

export type FunctionalPriority = 'P0' | 'P1' | 'P2'

export type FunctionalCaseType = '正常' | '异常' | '边界' | '状态流转'

export type FunctionalExecutionResult = '未执行' | '通过' | '失败' | '阻塞'

export type FunctionalAutomationStatus = '未运行' | '通过' | '失败'

export type AutomationStepAction =
  | 'goto'
  | 'click'
  | 'fill'
  | 'select'
  | 'assert_text'
  | 'assert_visible'
  | 'assert_url_contains'
  | 'wait_ms'

export interface AutomationStepOracle {
  text?: string
  [key: string]: unknown
}

export interface AutomationStep {
  action: AutomationStepAction
  selector?: string
  value?: string
  text?: string
  path?: string
  url?: string
  ms?: number
  // Tolerant accessible metadata & per-step oracle fields (backend: step.oracle={text:...} on assert_text/assert_url_contains)
  label?: string
  accessible_label?: string
  aria_label?: string
  element_label?: string
  target_label?: string
  accessible_name?: string
  role?: string
  accessible_role?: string
  aria_role?: string
  element_role?: string
  target_role?: string
  element_text?: string
  target_text?: string
  accessible_text?: string
  control_text?: string
  placeholder?: string
  name?: string
  meta?: Record<string, unknown> | null
  metadata?: Record<string, unknown> | null
  target_meta?: Record<string, unknown> | null
  element?: Record<string, unknown> | null
  oracle?: AutomationStepOracle | string | null
  expected_oracle?: unknown
}

export interface AutomationHealingEvent {
  step: number
  kind: string
  old: string
  new: string
  reason: string
  phase?: string | null
  timing?: string | null
  source?: string | null
  // Tolerant semantic rename / absent-selector healing fields
  strategy?: string | null
  method?: string | null
  match_type?: string | null
  matcher?: string | null
  matched_by?: string | null
  evidence?: string | Record<string, unknown> | null
  label?: string | null
  role?: string | null
  text?: string | null
  accessible_label?: string | null
  accessible_role?: string | null
  accessible_text?: string | null
  confidence?: number | null
  score?: number | null
  used_llm?: boolean | null
}

export interface AutomationRepairChange {
  step: number
  old: string
  new: string
  reason: string
}

export interface AutomationRepairPreview {
  case_id: string
  repaired_steps: AutomationStep[]
  changes: AutomationRepairChange[]
  diagnosis: string
  used_llm: boolean
}

export interface FunctionalCase {
  id: string
  session_id: string
  module: string
  test_point: string
  title: string
  priority: FunctionalPriority
  case_type: FunctionalCaseType
  precondition: string
  test_data: Record<string, string>
  steps: string
  expected: string
  actual: string
  result: FunctionalExecutionResult
  note: string
  enabled: boolean
  sort_order: number
  automation_steps: AutomationStep[]
  automation_status: FunctionalAutomationStatus
  automation_screenshot_url: string
  automation_duration_ms: number | null
  automation_failed_step: number | null
  automation_error: string
  automation_run_at: string
  automation_healing_events: AutomationHealingEvent[]
  automation_healed_steps: AutomationStep[]
  automation_failure_kind: string
  automation_diagnosis: string
  failure_category?: FailureCategoryValue | null
  failure_diagnosis?: string | null
  failure_suggestion?: string | null
  automation_failure_category?: FailureCategoryValue | null
  automation_failure_suggestion?: string | null
}

export interface FunctionalCaseDraft {
  id: string
  session_id?: string
  module: string
  test_point: string
  title: string
  priority: FunctionalPriority
  case_type: FunctionalCaseType
  precondition: string
  test_data?: Record<string, string>
  steps: string
  expected: string
  actual?: string
  result?: FunctionalExecutionResult
  note?: string
  enabled: boolean
  sort_order: number
  automation_steps?: AutomationStep[]
}

export type CredentialStorageBackend = 'keyring' | 'encrypted-file' | 'none'

export interface FunctionalTargetInfo {
  system_name: string
  target_url: string
  environment: string
  version_build: string
  test_account: string
  test_password: string
  browser_device: string
}

export type FunctionalSessionPatch = Partial<
  Pick<FunctionalSession, 'title'> & FunctionalTargetInfo
>

export interface FunctionalSession extends FunctionalTargetInfo {
  id: string
  title: string
  requirement_text: string
  created_at: string
  updated_at: string
  used_mock: boolean
}

export interface FunctionalTestPoint {
  module: string
  test_point: string
  case_count: number
}

export interface FunctionalStats {
  total: number
  enabled: number
  executed: number
  passed: number
  failed: number
  blocked: number
  unexecuted: number
  pass_rate: number | null
  target?: FunctionalTargetInfo
}

export interface FunctionalSessionDetail {
  session: FunctionalSession
  test_points: FunctionalTestPoint[]
  cases: FunctionalCase[]
  stats: FunctionalStats
  automation_cancelled?: boolean
  automation_completed?: number
  automation_pending?: number
}

export interface FunctionalSessionSummary {
  session: FunctionalSession
  stats: FunctionalStats
}

export interface FunctionalDefectDraft {
  case_id: string
  title: string
  body: string
  target?: FunctionalTargetInfo
}

export interface FunctionalCasePatchResponse {
  case: FunctionalCase
  stats: FunctionalStats
  cancelled?: boolean
}

export interface CancelAutomationResponse {
  ok: boolean
  cancelled: boolean
}

export interface DeleteFunctionalSessionResponse {
  ok: boolean
}

export interface FunctionalCaseDeleteResponse {
  stats: FunctionalStats
}

export interface GeneratedSteps {
  case_id: string
  automation_steps: AutomationStep[]
  warnings: string[]
  grounded: boolean
  used_mock: boolean
  snapshot_elements: number
}

export interface GenerateStepsBatchItem {
  case_id: string
  automation_steps: AutomationStep[]
  warnings: string[]
  grounded: boolean
  used_mock: boolean
  skipped: boolean
  cancelled?: boolean
  error?: string | null
}

export interface GenerateStepsBatchResult {
  detail: FunctionalSessionDetail
  results: GenerateStepsBatchItem[]
  generated: number
  skipped: number
  cancelled?: boolean
}

export interface StepGenProgress {
  jobId: string
  total: number
  completed: number
  generated: number
  skipped: number
  failed: number
  currentCaseId: string | null
  currentTitle: string | null
  elapsedMs: number
  cancelling: boolean
}

export interface StepGenStreamStartedEvent {
  type: 'started'
  job_id: string
  total: number
}

export interface StepGenStreamProgressEvent {
  type: 'progress'
  job_id?: string
  total: number
  completed: number
  generated: number
  skipped: number
  failed: number
  current_case_id?: string | null
  current_title?: string | null
  elapsed_ms: number
}

export interface StepGenStreamDoneEvent {
  type: 'done'
  cancelled: boolean
  batch: GenerateStepsBatchResult
}

export interface StepGenStreamErrorEvent {
  type: 'error'
  detail?: string
  message?: string
  kind?: string | null
}

export type StepGenStreamEvent =
  | StepGenStreamStartedEvent
  | StepGenStreamProgressEvent
  | StepGenStreamDoneEvent
  | StepGenStreamErrorEvent

export interface CancelStepGenResponse {
  ok: boolean
}
