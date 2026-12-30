import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { CollapsibleSection } from '@/components/ui/collapsible-section'
import { Monitor, Moon, Sun, Check, Globe } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { ACCENT_COLORS } from '@/lib/accent-colors'

const SUPPORTED_LANGUAGES = [
  { code: 'en' },
  { code: 'nl' },
  { code: 'de' },
] as const

interface AppearanceSectionProps {
  language: string
  setLanguage: (value: string) => void
  defaultTheme: string
  setDefaultTheme: (value: string) => void
  accentColor: string
  setAccentColor: (value: string) => void
  show: boolean
  setShow: (value: boolean) => void
  collapsible?: boolean
}

export function AppearanceSection({
  language,
  setLanguage,
  defaultTheme,
  setDefaultTheme,
  accentColor,
  setAccentColor,
  show,
  setShow,
  collapsible,
}: AppearanceSectionProps) {
  const t = useTranslations('settings')
  const themeOptions = [
    { value: 'auto', label: t('appearance.auto'), icon: Monitor, description: t('appearance.autoDescription') },
    { value: 'light', label: t('appearance.light'), icon: Sun, description: t('appearance.lightDescription') },
    { value: 'dark', label: t('appearance.dark'), icon: Moon, description: t('appearance.darkDescription') },
  ]

  return (
    <CollapsibleSection
      className="border-border"
      title={t('appearance.title')}
      description={t('appearance.description')}
      open={show}
      onOpenChange={setShow}
      contentClassName="space-y-4 border-t pt-4"
      collapsible={collapsible}
    >
      {/* Language */}
      <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
        <Label className="flex items-center gap-2">
          <Globe className="w-4 h-4" />
          {t('language.label')}
        </Label>
        <Select value={language} onValueChange={setLanguage}>
          <SelectTrigger className="w-full sm:w-64">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SUPPORTED_LANGUAGES.map((lang) => (
              <SelectItem key={lang.code} value={lang.code}>
                {t(`language.${lang.code}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          {t('language.hint')}
        </p>
      </div>

      {/* Theme Selection */}
      <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
        <Label>{t('appearance.defaultTheme')}</Label>
        <div className="grid grid-cols-3 gap-2">
          {themeOptions.map((option) => {
            const Icon = option.icon
            const isSelected = defaultTheme === option.value
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => setDefaultTheme(option.value)}
                className={`flex flex-col items-center gap-1 p-2 sm:p-3 rounded-lg border-2 transition-colors ${
                  isSelected
                    ? 'border-primary bg-primary/10'
                    : 'border-border hover:border-primary/50 hover:bg-muted/50'
                }`}
              >
                <Icon className={`w-5 h-5 ${isSelected ? 'text-primary' : 'text-muted-foreground'}`} />
                <span className={`text-xs sm:text-sm font-medium ${isSelected ? 'text-primary' : 'text-foreground'}`}>
                  {option.label}
                </span>
              </button>
            )
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          {t('appearance.themeToggleHint')}
        </p>
      </div>

      {/* Accent Color Selection */}
      <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
        <Label>{t('appearance.accentColor')}</Label>
        <div className="flex flex-wrap gap-3">
          {Object.entries(ACCENT_COLORS).map(([key, color]) => {
            const isSelected = accentColor === key
            return (
              <button
                key={key}
                type="button"
                onClick={() => setAccentColor(key)}
                className={`group relative flex flex-col items-center gap-1.5 p-2 rounded-lg border-2 transition-all ${
                  isSelected
                    ? 'border-foreground'
                    : 'border-transparent hover:border-border'
                }`}
                title={color.name}
              >
                <div
                  className="w-10 h-10 rounded-full flex items-center justify-center transition-transform group-hover:scale-110"
                  style={{ backgroundColor: color.hex }}
                >
                  {isSelected && <Check className="w-5 h-5 text-white" />}
                </div>
                <span className="text-xs text-muted-foreground">{t(`appearance.${key}` as any)}</span>
              </button>
            )
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          {t('appearance.accentColorHint')}
        </p>
      </div>
    </CollapsibleSection>
  )
}
