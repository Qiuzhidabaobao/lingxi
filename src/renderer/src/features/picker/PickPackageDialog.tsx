// 2026-12-03 · 1.0.0 选片包导出对话框：水印预览参数、套餐额度与工作室信息，选择保存位置后打包 zip 并展示结果。
import { useEffect, useState } from 'react'
import {
  Alert,
  Button,
  DatePicker,
  Descriptions,
  Form,
  Input,
  InputNumber,
  Modal,
  Segmented,
  Select,
  Slider,
  Space,
  Spin,
  Switch,
  Typography,
  message
} from 'antd'
import { CheckCircleOutlined, ExportOutlined, FolderOpenOutlined } from '@ant-design/icons'
import dayjs, { type Dayjs } from 'dayjs'
import { api } from '@/api'
import type {
  PickPackageExportOptions,
  PickPackageExportResult,
  PickProjectConfig
} from '@shared/types'

const { Text } = Typography

type WatermarkPosition = 'center' | 'tile' | 'bottom-right'

const WATERMARK_OPTIONS: Array<{ label: string; value: WatermarkPosition }> = [
  { label: '居中', value: 'center' },
  { label: '平铺', value: 'tile' },
  { label: '右下', value: 'bottom-right' }
]

/** 把工作室名等清洗成 Windows / macOS 都可用的文件名片段。 */
function sanitizeFilePart(value: string): string {
  return value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

/** 前端字符串截取目录（Windows 反斜杠 / 正斜杠都兼容），不引入 node:path。 */
function dirnameOf(path: string): string {
  const index = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
  return index > 0 ? path.slice(0, index) : path
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

export interface PickPackageDialogProps {
  open: boolean
  projectId: string
  /** 只导出某一场次；不传 = 项目内全部照片。 */
  sessionId?: string
  /** 只导出选片台勾选的照片；不传 = 按场次 / 全部。 */
  fileIds?: string[]
  config: PickProjectConfig
  onClose: () => void
  onExported?: (result: PickPackageExportResult) => void
}

export default function PickPackageDialog({
  open,
  projectId,
  sessionId,
  fileIds,
  config,
  onClose,
  onExported
}: PickPackageDialogProps): JSX.Element {
  const [longEdge, setLongEdge] = useState<800 | 1200 | 1600>(1600)
  const [quality, setQuality] = useState(75)
  const [watermarkText, setWatermarkText] = useState('')
  const [watermarkPosition, setWatermarkPosition] = useState<WatermarkPosition>('center')
  const [studioName, setStudioName] = useState('')
  const [contact, setContact] = useState('')
  const [deadline, setDeadline] = useState<Dayjs | null>(null)
  const [clientMessage, setClientMessage] = useState('')
  const [includedCount, setIncludedCount] = useState<number | null>(null)
  const [extraPrice, setExtraPrice] = useState<number | null>(null)
  const [hideAmount, setHideAmount] = useState(false)

  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<PickPackageExportResult | null>(null)

  // 每次打开都按项目配置重新预填，避免沿用上一次导出后改到一半的值。
  useEffect(() => {
    if (!open) return
    setResult(null)
    setBusy(false)
    setLongEdge(1600)
    setQuality(75)
    setWatermarkText(config.watermarkText?.trim() || 'XX摄影 仅供选片')
    setWatermarkPosition('center')
    setStudioName(config.studioName ?? '')
    setContact(config.contact ?? '')
    const parsedDeadline = config.deadline ? dayjs(config.deadline) : null
    setDeadline(parsedDeadline && parsedDeadline.isValid() ? parsedDeadline : null)
    setClientMessage(config.message ?? '')
    setIncludedCount(typeof config.includedCount === 'number' ? config.includedCount : null)
    setExtraPrice(typeof config.extraPrice === 'number' ? config.extraPrice : null)
    setHideAmount(false)
    // config 只作为打开时的预填快照，打开期间不跟随父组件刷新而重置表单。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const handleExport = async (): Promise<void> => {
    if (busy) return
    if (fileIds && !fileIds.length) {
      message.warning('当前范围没有可导出的照片')
      return
    }
    const zipName = `${sanitizeFilePart(studioName) || '选片'}-选片包-${dayjs().format('YYYYMMDD')}.zip`
    setBusy(true)
    try {
      const pickedPath = await api.picker.chooseExportPath(zipName)
      if (!pickedPath.ok) {
        message.error(pickedPath.error || '选择保存位置失败')
        return
      }
      if (!pickedPath.data) {
        message.info('已取消导出')
        return
      }
      const options: PickPackageExportOptions = {
        projectId,
        sessionId,
        fileIds,
        longEdge,
        quality,
        watermarkText: watermarkText.trim() || undefined,
        watermarkPosition,
        includedCount: includedCount ?? undefined,
        extraPrice: extraPrice ?? undefined,
        currency: 'CNY',
        studioName: studioName.trim() || undefined,
        contact: contact.trim() || undefined,
        deadline: deadline ? deadline.format('YYYY-MM-DD') : undefined,
        message: clientMessage.trim() || undefined,
        hideAmount,
        targetPath: pickedPath.data
      }
      const exported = await api.picker.exportPackage(options)
      if (!exported.ok || !exported.data) {
        message.error(exported.error || '生成选片包失败')
        return
      }
      setResult(exported.data)
      message.success(`选片包已生成，共 ${exported.data.photoCount} 张`)
      onExported?.(exported.data)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '生成选片包失败')
    } finally {
      setBusy(false)
    }
  }

  const openContainingFolder = async (): Promise<void> => {
    if (!result) return
    const folder = dirnameOf(result.zipPath)
    const opened = await api.common.openPath(folder)
    if (!opened.ok) message.error(opened.error || '打开所在文件夹失败')
  }

  const footer = result ? (
    <Space>
      <Button icon={<FolderOpenOutlined />} onClick={() => void openContainingFolder()}>
        打开所在文件夹
      </Button>
      <Button type="primary" onClick={onClose}>
        完成
      </Button>
    </Space>
  ) : (
    <Space>
      <Button disabled={busy} onClick={onClose}>
        取消
      </Button>
      <Button
        type="primary"
        icon={<ExportOutlined />}
        loading={busy}
        onClick={() => void handleExport()}
      >
        {busy ? '正在生成…' : '生成选片包'}
      </Button>
    </Space>
  )

  return (
    <Modal
      open={open}
      title="导出选片包"
      width={760}
      onCancel={() => {
        if (!busy) onClose()
      }}
      maskClosable={!busy}
      keyboard={!busy}
      destroyOnHidden
      footer={footer}
    >
      {result ? (
        <div className="pkg-result">
          <Alert
            type="success"
            showIcon
            icon={<CheckCircleOutlined />}
            message={`选片包已生成，共 ${result.photoCount} 张`}
            description="zip 内包含带水印的预览图、manifest 与选片结果模板，可发给客户在选片工具中标记后回传。"
          />
          <Descriptions size="small" column={1} bordered style={{ marginTop: 12 }}>
            <Descriptions.Item label="zip 路径">
              <Text copyable={{ text: result.zipPath }}>{result.zipPath}</Text>
            </Descriptions.Item>
            <Descriptions.Item label="照片张数">{result.photoCount} 张</Descriptions.Item>
            <Descriptions.Item label="文件体积">{formatBytes(result.bytes)}</Descriptions.Item>
            <Descriptions.Item label="跳过项">
              {result.skipped.length > 0 ? `${result.skipped.length} 张` : '无'}
            </Descriptions.Item>
          </Descriptions>
          {result.skipped.length > 0 && (
            <div className="pkg-skipped">
              <Text type="warning">以下 {result.skipped.length} 张未能打包：</Text>
              <ul>
                {result.skipped.slice(0, 50).map((item) => (
                  <li key={item.fileId}>
                    {item.name} · {item.reason}
                  </li>
                ))}
              </ul>
              {result.skipped.length > 50 && (
                <Text type="secondary">仅显示前 50 条，完整信息见导出日志。</Text>
              )}
            </div>
          )}
        </div>
      ) : (
        <Spin spinning={busy} tip="正在生成水印预览图，请稍候…">
          <div className="pkg-scroll">
            <Text type="secondary" className="pkg-scope">
              导出范围：
              {fileIds
                ? `本次选择 ${fileIds.length} 张照片`
                : sessionId
                  ? '当前场次的全部照片'
                  : '项目全部照片'}
              。预览图会按下方参数重新生成水印版本。
            </Text>
            {busy && (
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 12 }}
                message="正在生成水印预览图，请稍候…"
                description="照片较多时需要几分钟；生成期间请勿关闭窗口。"
              />
            )}
            <Form layout="vertical" requiredMark={false} disabled={busy}>
            <div className="pkg-grid">
              <Form.Item label="预览长边">
                <Segmented
                  value={longEdge}
                  options={[
                    { label: '800 px', value: 800 },
                    { label: '1200 px', value: 1200 },
                    { label: '1600 px', value: 1600 }
                  ]}
                  onChange={(value) => setLongEdge(value as 800 | 1200 | 1600)}
                />
              </Form.Item>
              <Form.Item label={`预览质量（${quality}）`}>
                <Slider
                  min={60}
                  max={80}
                  value={quality}
                  marks={{ 60: '60', 70: '70', 80: '80' }}
                  onChange={(value) => setQuality(value)}
                />
              </Form.Item>
            </div>

            <div className="pkg-grid">
              <Form.Item label="水印文字">
                <Input
                  value={watermarkText}
                  maxLength={60}
                  placeholder="XX摄影 仅供选片"
                  onChange={(event) => setWatermarkText(event.target.value)}
                />
              </Form.Item>
              <Form.Item label="水印位置">
                <Select<WatermarkPosition>
                  value={watermarkPosition}
                  options={WATERMARK_OPTIONS}
                  onChange={(value) => setWatermarkPosition(value)}
                />
              </Form.Item>
            </div>

            <div className="pkg-grid">
              <Form.Item label="工作室名">
                <Input
                  value={studioName}
                  maxLength={60}
                  placeholder="例如：XX 摄影工作室"
                  onChange={(event) => setStudioName(event.target.value)}
                />
              </Form.Item>
              <Form.Item label="联系方式">
                <Input
                  value={contact}
                  maxLength={80}
                  placeholder="微信 / 电话（会写入 manifest）"
                  onChange={(event) => setContact(event.target.value)}
                />
              </Form.Item>
            </div>

            <div className="pkg-grid">
              <Form.Item label="选片截止日期">
                <DatePicker
                  style={{ width: '100%' }}
                  value={deadline}
                  format="YYYY-MM-DD"
                  placeholder="选择截止日期"
                  onChange={(value) => setDeadline(value)}
                />
              </Form.Item>
              <Form.Item label="给客户的一句话">
                <Input
                  value={clientMessage}
                  maxLength={120}
                  placeholder="例如：请优先看第一套，选中后微信告诉我"
                  onChange={(event) => setClientMessage(event.target.value)}
                />
              </Form.Item>
            </div>

            <div className="pkg-grid">
              <Form.Item label="套餐含精修张数">
                <InputNumber
                  min={0}
                  precision={0}
                  style={{ width: '100%' }}
                  value={includedCount}
                  placeholder="不填则不显示额度"
                  onChange={(value) => setIncludedCount(typeof value === 'number' ? value : null)}
                />
              </Form.Item>
              <Form.Item label="加片单价（元/张）">
                <InputNumber
                  min={0}
                  precision={2}
                  style={{ width: '100%' }}
                  value={extraPrice}
                  placeholder="不填则隐藏金额"
                  addonAfter="元"
                  onChange={(value) => setExtraPrice(typeof value === 'number' ? value : null)}
                />
              </Form.Item>
            </div>

            <Form.Item label="隐藏加片金额">
              <Space size={8}>
                <Switch checked={hideAmount} onChange={(checked) => setHideAmount(checked)} />
                <Text type="secondary">开启后客户端只显示超出张数，不显示单价与总价。</Text>
              </Space>
            </Form.Item>
            </Form>
          </div>
        </Spin>
      )}
    </Modal>
  )
}
