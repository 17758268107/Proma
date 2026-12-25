/**
 * SettingsStepperRow - 数值步进设置行
 *
 * 左侧标签与描述，右侧「− 当前值 +」步进器；到达上下限时对应按钮置灰。
 * 用于连续数值设置项（如正文 / 代码 / 终端三轴字号）。
 */

import * as React from 'react'
import { Minus, Plus } from 'lucide-react'
import { LABEL_CLASS, DESCRIPTION_CLASS, ROW_CLASS } from './SettingsUIConstants'
import { cn } from '@/lib/utils'

interface SettingsStepperRowProps {
  /** 标签文本 */
  label: string
  /** 描述文本（可选） */
  description?: string
  /** 当前数值 */
  value: number
  /** 下限 */
  min: number
  /** 上限 */
  max: number
  /** 步长（默认 1） */
  step?: number
  /** 数值单位后缀（如 'px'），拼接在数字后展示 */
  unit?: string
  /** 变更回调（传入步进后的数值，调用方自行钳制） */
  onChange: (value: number) => void
  /** 是否禁用 */
  disabled?: boolean
}

/** 步进按钮的公共样式：与分段控件保持同一套 hover / disabled 语言 */
const STEPPER_BUTTON_CLASS = cn(
  'flex size-7 items-center justify-center rounded-md',
  'text-muted-foreground transition-colors',
  'hover:bg-muted hover:text-foreground',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
  'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
)

interface StepperButtonProps {
  /** 无障碍名称，例如「减小正文文字」 */
  ariaLabel: string
  /** 图标组件 */
  icon: React.ComponentType<{ className?: string }>
  disabled: boolean
  onClick: () => void
}

function StepperButton({ ariaLabel, icon: Icon, disabled, onClick }: StepperButtonProps): React.ReactElement {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
      className={STEPPER_BUTTON_CLASS}
    >
      <Icon className="size-4" />
    </button>
  )
}

export function SettingsStepperRow({
  label,
  description,
  value,
  min,
  max,
  step = 1,
  unit,
  onChange,
  disabled,
}: SettingsStepperRowProps): React.ReactElement {
  return (
    <div className={ROW_CLASS}>
      <div className="flex-1 min-w-0 mr-4">
        <div className={LABEL_CLASS}>{label}</div>
        {description && (
          <div className={cn(DESCRIPTION_CLASS, 'mt-0.5')}>{description}</div>
        )}
      </div>
      <div className="flex items-center gap-1">
        <StepperButton
          ariaLabel={`减小${label}`}
          icon={Minus}
          disabled={disabled || value <= min}
          onClick={() => onChange(value - step)}
        />
        {/* 固定宽度 + 等宽数字，避免步进时数值抖动 */}
        <span className="min-w-14 text-center text-sm font-medium text-foreground tabular-nums">
          {unit ? `${value} ${unit}` : value}
        </span>
        <StepperButton
          ariaLabel={`增大${label}`}
          icon={Plus}
          disabled={disabled || value >= max}
          onClick={() => onChange(value + step)}
        />
      </div>
    </div>
  )
}
