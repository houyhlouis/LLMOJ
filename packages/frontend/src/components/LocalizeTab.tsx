import React from "react";

import style from "./LocalizeTab.module.less";

import { Locale } from "@/interfaces/Locale";
import { Dropdown, Flag, Menu, Tab } from "semantic-ui-react";
import localeMeta from "@/locales/meta";
import { useLocalizer } from "@/utils/hooks";
import { actsAsButton, keyboardMenu } from "@/utils/keyboard";

interface LocalizeTabProps {
  className?: string;
  locales: Locale[];
  activeLocale: Locale;
  item: (locale: Locale, isDefault: boolean, isOnly: boolean) => React.ReactNode;
  /** Shown after the language's name */
  note?: (locale: Locale) => React.ReactNode;
  /** Without it, `locales` are all there are */
  onAddLocale?: (locale: Locale) => void;
  onSetActiveLocale: (locale: Locale) => void;
}

export const LocalizeTab: React.FC<LocalizeTabProps> = props => {
  const _ = useLocalizer("language");

  const missing = (Object.keys(localeMeta) as Locale[]).filter(locale => !props.locales.includes(locale));
  const addTab = {
    menuItem: (
      <Dropdown
        {...keyboardMenu}
        aria-label={_("common.controls.add")}
        key="add"
        item
        icon="add"
        // Fix Semantic UI attempts to pass a active={false} to this menu item
        active=""
        disabled={missing.length === 0}
        className={`icon ${style.toolbarMenuIconItem}`}
      >
        <Dropdown.Menu>
          {missing.map(locale => (
            <Dropdown.Item
              key={locale}
              flag={localeMeta[locale].flag}
              text={_(`.${locale}`)}
              onClick={() => props.onAddLocale(locale)}
            />
          ))}
        </Dropdown.Menu>
      </Dropdown>
    ),
    pane: {
      key: "add",
      content: null
    }
  };

  return (
    <Tab
      className={props.className}
      activeIndex={props.locales.indexOf(props.activeLocale)}
      onTabChange={(e, { activeIndex }) =>
        activeIndex !== props.locales.length && props.onSetActiveLocale(props.locales[activeIndex])
      }
      menu={{ pointing: true, className: style.tabs }}
      panes={[
        ...props.locales.map((locale, i) => ({
          menuItem: (
            <Menu.Item key={locale} {...actsAsButton} aria-pressed={locale === props.activeLocale}>
              <Flag name={localeMeta[locale].flag as any} />
              {_(`.${locale}`)}
              {props.note?.(locale)}
            </Menu.Item>
          ),
          pane: {
            key: locale,
            className: style.localeTabPane,
            content: props.item(locale, i === 0, props.locales.length === 1)
          }
        })),
        ...(props.onAddLocale ? [addTab] : [])
      ]}
      renderActiveOnly={false}
    />
  );
};
