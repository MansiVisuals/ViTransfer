"use client"

import * as React from "react"
import { ChevronDown, ChevronUp } from "lucide-react"

import { cn } from "@/lib/utils"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

interface CollapsibleSectionProps {
  title: React.ReactNode
  description?: React.ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  children: React.ReactNode
  className?: string
  contentClassName?: string
  /** When false, section is always open with no toggle chevron. Default true. */
  collapsible?: boolean
}

export function CollapsibleSection({
  title,
  description,
  open,
  onOpenChange,
  children,
  className,
  contentClassName,
  collapsible = true,
}: CollapsibleSectionProps) {
  const contentId = React.useId()
  const isOpen = collapsible ? open : true

  const toggle = React.useCallback(() => {
    if (collapsible) onOpenChange(!open)
  }, [collapsible, onOpenChange, open])

  return (
    <Card className={className}>
      <CardHeader
        role={collapsible ? "button" : undefined}
        tabIndex={collapsible ? 0 : undefined}
        aria-expanded={collapsible ? isOpen : undefined}
        aria-controls={collapsible ? contentId : undefined}
        className={cn(collapsible && "cursor-pointer hover:bg-accent/50 transition-colors")}
        onClick={collapsible ? toggle : undefined}
        onKeyDown={collapsible ? (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault()
            toggle()
          }
        } : undefined}
      >
        <div className="flex items-center justify-between">
          <div>
            <CardTitle>{title}</CardTitle>
            {description ? <CardDescription>{description}</CardDescription> : null}
          </div>
          {collapsible && (
            isOpen ? (
              <ChevronUp className="w-5 h-5 text-muted-foreground flex-shrink-0" />
            ) : (
              <ChevronDown className="w-5 h-5 text-muted-foreground flex-shrink-0" />
            )
          )}
        </div>
      </CardHeader>

      {isOpen ? (
        <CardContent id={contentId} className={contentClassName}>
          {children}
        </CardContent>
      ) : null}
    </Card>
  )
}

