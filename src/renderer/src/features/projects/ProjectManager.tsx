// 2026-12-03 · 1.0.0 项目级行业方向：新建可选、编辑可转换，标准文件夹跟随行业。
import { useCallback, useEffect, useState } from 'react'
import {
  Card,
  Checkbox,
  Form,
  Input,
  Button,
  Space,
  Modal,
  message,
  Table,
  Tooltip,
  Typography,
  Alert,
  Select,
  Tag
} from 'antd'
import {
  FolderOpenOutlined,
  PlusOutlined,
  EditOutlined,
  DeleteOutlined,
  SyncOutlined,
  CheckCircleOutlined,
  UploadOutlined
} from '@ant-design/icons'
import type { TableColumnsType } from 'antd'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { Project } from '@shared/types'
import { resolveIndustry, standardFoldersFor, INDUSTRY_PROFILES, type Industry } from '@shared/industry'
import { finalLabelName } from '@/utils/industryLabels'

interface CreateFormValues {
  name: string
  /** 留空时由主进程弹窗询问创建位置，并按项目名称自动建文件夹 */
  rootPath?: string
  createFolders?: boolean
  description?: string
  industry?: Industry
}

export default function ProjectManager(): JSX.Element {
  const { currentProjectId, setProject } = useAppStore()
  /** 把最新项目列表同步到全局 store：顶部「切换项目」下拉共用这份数据，新建 / 改名 / 删除后立即生效。 */
  const syncProjects = useAppStore((s) => s.setProjects)

  // 项目
  const [projects, setProjects] = useState<Project[]>([])
  const [leaders, setLeaders] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [createForm] = Form.useForm<CreateFormValues>()
  const [editForm] = Form.useForm<CreateFormValues>()
  const [editing, setEditing] = useState<Project | null>(null)
  /** 新建项目默认方向：来自设置，未设置时 brand。 */
  const [defaultIndustry, setDefaultIndustry] = useState<Industry>('brand')
  const bindingFolder = Boolean(Form.useWatch('rootPath', createForm)?.trim())
  const createIndustry = resolveIndustry(Form.useWatch('industry', createForm) ?? defaultIndustry)
  /** 待删除的项目：非空时打开「保留文件 / 删除文件」三选一弹窗 */
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null)
  /** 删除请求进行中：禁用取消与遮罩关闭，避免重复提交 */
  const [deleteBusy, setDeleteBusy] = useState(false)

  // 软件级「我的 LOGO」：作为新建报价单的默认 LOGO
  const [myLogo, setMyLogo] = useState<string | null>(null)
  const [logoUploading, setLogoUploading] = useState(false)

  /** 并行读取每个项目的项目属性，取出「负责人」（失败留空） */
  const loadLeaders = useCallback(async (list: Project[]): Promise<void> => {
    const map: Record<string, string> = {}
    await Promise.all(
      list.map(async (p) => {
        try {
          const r = await api.properties.get(p.id)
          map[p.id] = r.ok && r.data ? r.data.leader || '' : ''
        } catch {
          map[p.id] = ''
        }
      })
    )
    setLeaders(map)
  }, [])

  const loadProjects = useCallback(async () => {
    setLoading(true)
    try {
      const r = await api.projects.list()
      if (!r.ok || !r.data) {
        message.error(r.error || '加载项目列表失败')
        return
      }
      setProjects(r.data)
      // 同步给顶部下拉：否则新建项目后下拉里没有它，Select 会把项目 id 当文本显示（看起来像乱码）
      syncProjects(r.data)
      await loadLeaders(r.data)
    } finally {
      setLoading(false)
    }
  }, [loadLeaders])

  useEffect(() => {
    void loadProjects()
  }, [loadProjects])

  // 新建项目的默认方向：读取设置并回填表单；失败时保持 brand。
  useEffect(() => {
    let alive = true
    void api.settings
      .get()
      .then((r) => {
        if (!alive || !r.ok || !r.data) return
        const industry = resolveIndustry(r.data.defaultIndustry)
        setDefaultIndustry(industry)
        createForm.setFieldValue('industry', industry)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [createForm])

  /** 读取软件级「我的 LOGO」：失败静默，不影响项目管理其它功能 */
  const loadMyLogo = useCallback(async (): Promise<void> => {
    try {
      const r = await api.common.getMyLogo()
      if (r.ok) setMyLogo(r.data ? r.data.dataUrl : null)
    } catch {
      // 读取失败时保持「暂无 LOGO」
    }
  }, [])

  useEffect(() => {
    void loadMyLogo()
  }, [loadMyLogo])

  /** 上传软件级 LOGO：用户取消选择时接口返回 null，不提示 */
  const uploadMyLogo = async (): Promise<void> => {
    setLogoUploading(true)
    try {
      const r = await api.common.uploadMyLogo()
      if (!r.ok) {
        message.error(r.error || '上传 LOGO 失败')
        return
      }
      if (!r.data) return
      setMyLogo(r.data.dataUrl)
      message.success('LOGO 已上传')
    } catch (e) {
      message.error(e instanceof Error ? e.message : '上传 LOGO 失败')
    } finally {
      setLogoUploading(false)
    }
  }

  /** 清除软件级 LOGO：报价单将不再默认带公司 Logo */
  const clearMyLogo = (): void => {
    Modal.confirm({
      title: '清除「我的 LOGO」？',
      content: '清除后，新建报价单将不再默认带公司 Logo。',
      okText: '清除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          const r = await api.common.clearMyLogo()
          if (!r.ok) {
            message.error(r.error || '清除 LOGO 失败')
            return
          }
          setMyLogo(null)
          message.success('LOGO 已清除')
        } catch (e) {
          message.error(e instanceof Error ? e.message : '清除 LOGO 失败')
        }
      }
    })
  }

  // ---------------- 项目操作 ----------------
  const chooseFolder = async (): Promise<void> => {
    const r = await api.common.openFolder()
    if (r.ok && r.data) createForm.setFieldValue('rootPath', r.data)
    else if (!r.ok) message.error(r.error || '选择文件夹失败')
  }

  const onFinishCreate = async (values: CreateFormValues): Promise<void> => {
    const r = await api.projects.create({
      name: values.name,
      // 留空则交给主进程弹窗询问位置，不在渲染端兜底成某个默认路径
      rootPath: values.rootPath?.trim() || undefined,
      createFolders: !values.rootPath?.trim() || values.createFolders === true,
      description: values.description?.trim() || undefined,
      industry: values.industry ?? defaultIndustry
    })
    if (!r.ok) {
      message.error(r.error || '创建项目失败')
      return
    }
    // data 为 null 表示用户在询问窗口里点了取消：不算失败，不弹错误
    if (!r.data) {
      message.info('已取消创建')
      return
    }
    const project = r.data
    // 创建后直接切到新项目：方便用户马上去文件库看到扫描结果
    setProject(project.id, project.name)
    message.success('项目创建成功，正在扫描文件…')
    createForm.resetFields()
    await loadProjects()

    // 创建成功后自动扫描一次（scan 抛异常时用 warning 兜底，不影响已创建的项目）
    const scan = await api.projects.scan(project.id).catch(() => null)
    if (!scan) {
      message.warning('自动扫描出错，可稍后在项目列表点「重新扫描」')
    } else if (scan.ok) {
      const stats = scan.data
      message.success(
        stats
          ? `扫描完成：${stats.fileCount} 个文件，${stats.finalCount} 个${finalLabelName()}，${stats.categoryCount} 个分类`
          : '扫描完成'
      )
    } else {
      message.warning(scan.error || '自动扫描失败，可稍后在项目列表点「重新扫描」')
    }
    await loadProjects()
    const state = useAppStore.getState()
    if (state.currentProjectId === project.id && state.activeFeature === 'projects') state.openProject(project)
  }

  const openEdit = (p: Project): void => {
    setEditing(p)
    editForm.setFieldsValue({
      name: p.name,
      rootPath: p.rootPath,
      description: p.description,
      industry: resolveIndustry(p.industry)
    })
  }

  const onFinishEdit = async (values: CreateFormValues): Promise<void> => {
    if (!editing) return
    const nextIndustry = resolveIndustry(values.industry ?? editing.industry)
    const prevIndustry = resolveIndustry(editing.industry)
    if (nextIndustry !== prevIndustry && !(await confirmIndustryChange(editing, nextIndustry))) {
      return
    }
    const r = await api.projects.update(editing.id, {
      name: values.name,
      rootPath: values.rootPath,
      description: values.description?.trim() || undefined,
      industry: nextIndustry
    })
    if (!r.ok || !r.data) {
      if (r.error === '已取消操作') message.info(r.error)
      else message.error(r.error || '更新项目失败')
      return
    }
    message.success(nextIndustry === prevIndustry ? '项目已更新' : '项目方向已转换')
    if (currentProjectId === editing.id) setProject(editing.id, r.data.name)
    setEditing(null)
    await loadProjects()
  }

  /** 方向转换二次确认：明确告知哪些数据会隐藏、标注语义会变、标准文件夹不回溯。 */
  const confirmIndustryChange = (project: Project, next: Industry): Promise<boolean> =>
    new Promise((resolve) => {
      const from = INDUSTRY_PROFILES[resolveIndustry(project.industry)].displayName
      const to = INDUSTRY_PROFILES[next].displayName
      Modal.confirm({
        title: `把「${project.name}」从${from}转换为${to}？`,
        width: 520,
        content: (
          <Space direction="vertical" size={6} style={{ fontSize: 13 }}>
            <span>· 数据只隐藏、不删除：选片 / 品牌资产等对方模块数据保留，切回即恢复。</span>
            <span>· 标注按角色重新解释：定稿 / 印刷交付由目标行业配置决定，不改标注数据。</span>
            <span>· 已保存的报价单列定义快照保持原样，标准文件夹不回溯（只影响新建项目）。</span>
          </Space>
        ),
        okText: '确认转换',
        cancelText: '取消',
        onOk: () => resolve(true),
        onCancel: () => resolve(false)
      })
    })

  const rescan = async (p: Project): Promise<void> => {
    const r = await api.projects.scan(p.id)
    if (!r.ok || !r.data) {
      message.error(r.error || '扫描失败')
      return
    }
    message.success(
      `扫描完成：共 ${r.data.fileCount} 个文件，${r.data.finalCount} 个${finalLabelName()}，` +
        `${r.data.versionCount} 个版本，${r.data.categoryCount} 个分类`
    )
    await loadProjects()
  }

  /** 打开删除弹窗，由用户选择「保留文件」还是「删除文件」 */
  const removeProject = (p: Project): void => {
    setDeleteTarget(p)
  }

  /** 关闭删除弹窗；删除请求进行中不允许关闭 */
  const closeDeleteModal = (): void => {
    if (!deleteBusy) setDeleteTarget(null)
  }

  /** 执行删除：deleteFiles=false 只清索引，true 额外把项目文件夹移入回收站 */
  const confirmRemove = async (deleteFiles: boolean): Promise<void> => {
    if (!deleteTarget) return
    const target = deleteTarget
    setDeleteBusy(true)
    try {
      const r = await api.projects.remove(target.id, { deleteFiles })
      if (!r.ok) {
        if (r.error === '已取消操作') message.info(r.error)
      else message.error(r.error || '删除项目失败')
        return
      }
      message.success(
        deleteFiles
          ? `项目「${target.name}」及其文件夹已移入回收站`
          : `项目「${target.name}」已从软件移除，磁盘文件已保留`
      )
      if (currentProjectId === target.id) setProject(null, '')
      setDeleteTarget(null)
      await loadProjects()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '删除项目失败')
    } finally {
      setDeleteBusy(false)
    }
  }

  const columns: TableColumnsType<Project> = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      width: 180,
      ellipsis: true
    },
    {
      title: '方向',
      key: 'industry',
      width: 110,
      render: (_, p) => {
        const industry = resolveIndustry(p.industry)
        return (
          <Tag color={industry === 'photo' ? 'cyan' : 'blue'}>
            {INDUSTRY_PROFILES[industry].displayName}
          </Tag>
        )
      }
    },
    {
      title: '文件地址',
      dataIndex: 'rootPath',
      key: 'rootPath',
      ellipsis: true
    },
    {
      title: '最后修改时间',
      key: 'updatedAt',
      width: 180,
      render: (_, p) => (p.updatedAt ? new Date(p.updatedAt).toLocaleString('zh-CN') : '-')
    },
    {
      title: '负责人',
      key: 'leader',
      width: 120,
      ellipsis: true,
      render: (_, p) => leaders[p.id] || '-'
    },
    {
      title: '',
      key: 'action',
      width: 150,
      align: 'right',
      render: (_, p) => {
        return (
          <Space size={0}>
            <Tooltip title="打开项目">
              <Button
                size="small"
                type="text"
                icon={<CheckCircleOutlined />}
                onClick={() => useAppStore.getState().openProject(p)}
              />
            </Tooltip>
            <Tooltip title="编辑">
              <Button
                size="small"
                type="text"
                icon={<EditOutlined />}
                onClick={() => openEdit(p)}
              />
            </Tooltip>
            <Tooltip title="重新扫描">
              <Button
                size="small"
                type="text"
                icon={<SyncOutlined />}
                onClick={() => void rescan(p)}
              />
            </Tooltip>
            <Tooltip title="删除">
              <Button
                size="small"
                type="text"
                danger
                icon={<DeleteOutlined />}
                onClick={() => removeProject(p)}
              />
            </Tooltip>
          </Space>
        )
      }
    }
  ]

  return (
    <div>
      {/* 软件级「我的 LOGO」：新建报价单默认使用 */}
      <Card title="我的 LOGO" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
          {myLogo ? (
            <img
              src={myLogo}
              alt="我的 LOGO 预览"
              style={{
                maxHeight: 64,
                maxWidth: 180,
                objectFit: 'contain',
                padding: 4,
                border: '1px solid #f0f0f0',
                borderRadius: 4,
                background: '#fff'
              }}
            />
          ) : (
            <div
              style={{
                width: 140,
                height: 56,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                border: '1px dashed #d9d9d9',
                borderRadius: 4,
                color: '#bfbfbf',
                background: '#fafafa',
                fontSize: 12
              }}
            >
              暂无 LOGO
            </div>
          )}
          <Space direction="vertical" size={8}>
            <Space wrap>
              <Button
                type="primary"
                icon={<UploadOutlined />}
                loading={logoUploading}
                onClick={() => void uploadMyLogo()}
              >
                上传 LOGO
              </Button>
              <Button disabled={!myLogo} onClick={clearMyLogo}>
                清除
              </Button>
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              用于报价单默认 LOGO，支持 PNG/JPG/WEBP，≤5MB
            </Typography.Text>
          </Space>
        </div>
      </Card>

      {/* 新建项目 */}
      <Card title="新建项目" style={{ marginBottom: 16 }}>
        <Form form={createForm} layout="vertical" onFinish={onFinishCreate}>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <Form.Item
              name="name"
              label="项目名称"
              rules={[{ required: true, message: '请输入项目名称' }]}
            >
              <Input placeholder="项目名称" style={{ width: 200 }} />
            </Form.Item>
            <Form.Item name="rootPath" label="项目目录">
              <Input
                placeholder="留空：点击创建后选择位置，按项目名称自动创建"
                style={{ width: 320 }}
                addonAfter={
                  <Button type="text" size="small" icon={<FolderOpenOutlined />} onClick={chooseFolder}>
                    选择
                  </Button>
                }
              />
            </Form.Item>
            <Form.Item name="industry" label="所属方向" initialValue={defaultIndustry}>
              <Select
                style={{ width: 140 }}
                options={(['brand', 'photo'] as Industry[]).map((key) => ({
                  value: key,
                  label: INDUSTRY_PROFILES[key].displayName
                }))}
              />
            </Form.Item>
            <Form.Item name="description" label="描述">
              <Input.TextArea placeholder="描述（可选）" style={{ width: 220 }} rows={1} />
            </Form.Item>
            <Form.Item>
              <Button type="primary" htmlType="submit" icon={<PlusOutlined />}>
                创建项目
              </Button>
            </Form.Item>
          </div>
          {/* 项目目录留空时的行为说明：浅色小字，说明弹窗选择 + 按项目名称建文件夹 */}
          <div style={{ fontSize: 12, color: 'rgba(0, 0, 0, 0.45)', marginTop: -8 }}>
            {bindingFolder ? (
              <Form.Item name="createFolders" valuePropName="checked" noStyle>
                <Checkbox>接管已有目录时补建「{standardFoldersFor(createIndustry).join(' / ')}」子目录（默认只扫描）</Checkbox>
              </Form.Item>
            ) : <>创建时选择上级目录，按项目名称新建文件夹及「{standardFoldersFor(createIndustry).join(' / ')}」子目录。也可以将项目包 ZIP 拖入窗口导入。</>}
          </div>
        </Form>
      </Card>

      {/* 项目列表 */}
      <Card title="项目列表">
        <Table<Project>
          rowKey="id"
          loading={loading}
          columns={columns}
          dataSource={projects}
          scroll={{ x: 900 }}
          pagination={false}
          locale={{ emptyText: '暂无项目，请先创建' }}
        />
      </Card>

      {/* 编辑项目弹窗 */}
      <Modal
        title="编辑项目"
        open={!!editing}
        onCancel={() => setEditing(null)}
        onOk={() => editForm.submit()}
        okText="保存"
        cancelText="取消"
        forceRender
      >
        <Form form={editForm} layout="vertical" onFinish={onFinishEdit}>
          <Form.Item
            name="name"
            label="项目名称"
            rules={[{ required: true, message: '请输入项目名称' }]}
          >
            <Input placeholder="项目名称" />
          </Form.Item>
          <Form.Item
            name="rootPath"
            label="源文件目录"
            rules={[{ required: true, message: '请输入或选择源文件目录' }]}
          >
            <Input placeholder="源文件目录（绝对路径）" />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea placeholder="描述（可选）" rows={3} />
          </Form.Item>
          <Form.Item
            name="industry"
            label="所属方向"
            extra="转换后数据只隐藏不删除；标注按角色重新解释；标准文件夹不回溯（只影响新建项目）。"
          >
            <Select
              options={(['brand', 'photo'] as Industry[]).map((key) => ({
                value: key,
                label: INDUSTRY_PROFILES[key].displayName
              }))}
            />
          </Form.Item>
        </Form>
      </Modal>

      {/* 删除项目弹窗：保留文件 / 删除文件 三选一 */}
      <Modal
        title="删除项目"
        open={Boolean(deleteTarget)}
        onCancel={closeDeleteModal}
        maskClosable={!deleteBusy}
        footer={
          <Space>
            <Button onClick={closeDeleteModal} disabled={deleteBusy}>
              取消
            </Button>
            <Button onClick={() => void confirmRemove(false)} loading={deleteBusy}>
              保留文件
            </Button>
            <Button danger onClick={() => void confirmRemove(true)} loading={deleteBusy}>
              删除文件
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Typography.Text>将把项目「{deleteTarget?.name}」从软件中移除。</Typography.Text>
          <Typography.Text type="secondary">
            保留文件：只删除软件里的索引 / 分类 / 版本记录，磁盘上的源文件保持不动。
          </Typography.Text>
          <Typography.Text type="secondary">
            删除文件：把整个项目文件夹移入系统回收站（可从回收站还原）。
          </Typography.Text>
          <Typography.Text code copyable style={{ wordBreak: 'break-all' }}>
            {deleteTarget?.rootPath}
          </Typography.Text>
          <Alert
            type="warning"
            showIcon
            message="「删除文件」会移走上面这个文件夹，请确认路径无误。"
          />
        </Space>
      </Modal>
    </div>
  )
}
