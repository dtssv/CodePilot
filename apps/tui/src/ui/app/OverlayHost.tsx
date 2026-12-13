import { Box } from "ink";
import React from "react";
import {
  type SelectAction,
  SelectMenu,
  type SelectMenuSearch,
  type SelectOption,
  TextPrompt,
} from "../SelectMenu.js";

export interface SelectOverlayState {
  title: string;
  options: SelectOption[];
  current?: string;
  emptyText?: string;
  actions?: readonly SelectAction[];
  search?: SelectMenuSearch;
  onPick: (value: string) => void;
}

export interface TextOverlayState {
  title: string;
  placeholder?: string;
  initialValue?: string;
  allowEmptySubmit?: boolean;
  onSubmit: (text: string) => void;
  /** Overrides the default cancel (close) — e.g. to reopen the picker the
   * prompt was launched from. */
  onCancel?: () => void;
}

export function OverlayHost(props: {
  selectOverlay: SelectOverlayState | null;
  setSelectOverlay: (overlay: SelectOverlayState | null) => void;
  textOverlay: TextOverlayState | null;
  setTextOverlay: (overlay: TextOverlayState | null) => void;
}): React.ReactElement | null {
  const { selectOverlay, setSelectOverlay, textOverlay, setTextOverlay } = props;
  if (selectOverlay) {
    return (
      <Box paddingX={1} marginY={1}>
        <SelectMenu
          title={selectOverlay.title}
          options={selectOverlay.options}
          current={selectOverlay.current}
          emptyText={selectOverlay.emptyText}
          actions={selectOverlay.actions}
          search={selectOverlay.search}
          onPick={selectOverlay.onPick}
          onCancel={() => setSelectOverlay(null)}
        />
      </Box>
    );
  }
  if (textOverlay) {
    return (
      <Box paddingX={1} marginY={1}>
        <TextPrompt
          title={textOverlay.title}
          placeholder={textOverlay.placeholder}
          initialValue={textOverlay.initialValue}
          allowEmptySubmit={textOverlay.allowEmptySubmit}
          onSubmit={textOverlay.onSubmit}
          onCancel={() => {
            if (textOverlay.onCancel) textOverlay.onCancel();
            else setTextOverlay(null);
          }}
        />
      </Box>
    );
  }
  return null;
}
