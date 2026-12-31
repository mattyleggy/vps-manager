// The terminal (xterm.js) and the config editor (Monaco) take colours as values, not CSS, so they
// are read here from the theme's --term-* and --ed-* variables. Both follow a change of theme at
// once: listen for THEME_EVENT on window and read them again.
export const THEME_EVENT = 'theme-changed';

const reader = () => {
  const css = getComputedStyle(document.documentElement);
  return (name) => css.getPropertyValue(name).trim();
};

export function terminalTheme() {
  const v = reader();
  const theme = { background: v('--term-bg'), foreground: v('--term-fg'), cursor: v('--term-cursor'), cursorAccent: v('--term-bg'), selectionBackground: `${v('--term-select')}59` };
  for (const c of ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']) {
    theme[c] = v(`--term-${c}`);
    theme[`bright${c[0].toUpperCase()}${c.slice(1)}`] = v(`--term-${c}-2`);
  }
  return theme;
}

/** (Re)define the editor's theme from the current one. Editors already open repaint by themselves. */
export function defineEditorTheme(monaco) {
  const v = reader();
  const token = (name, color, fontStyle) => ({ token: name, foreground: v(color).slice(1), ...(fontStyle && { fontStyle }) });
  const tint = v('--ed-tint');
  const accent = v('--ed-accent');
  const bg = v('--ed-bg');
  const widget = v('--ed-widget');
  monaco.editor.defineTheme('vpsm', {
    base: v('--ed-base') === 'light' ? 'vs' : 'vs-dark',
    inherit: true,
    rules: [
      token('comment', '--ed-comment', 'italic'),
      token('keyword', '--ed-keyword', 'bold'),
      token('keyword.flag', '--ed-flag'),
      token('type', '--ed-type'),
      token('type.unknown', '--ed-type-2'),
      token('variable', '--ed-variable'),
      token('string', '--ed-string'),
      token('string.quote', '--ed-string'),
      token('string.escape', '--ed-escape'),
      token('string.link', '--ed-link'),
      token('number', '--ed-number'),
      token('operator', '--ed-operator'),
      token('attribute.name', '--ed-attr'),
      token('delimiter', '--ed-punct'),
      token('identifier', '--ed-fg'),
    ],
    colors: {
      'editor.background': bg,
      'editor.foreground': v('--ed-fg'),
      'editorLineNumber.foreground': v('--ed-line-no'),
      'editorLineNumber.activeForeground': v('--ed-line-no-2'),
      'editor.lineHighlightBackground': `${tint}08`,
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': `${accent}40`,
      'editor.inactiveSelectionBackground': `${accent}22`,
      'editorCursor.foreground': v('--ed-cursor'),
      'editorIndentGuide.background1': `${tint}0d`,
      'editorIndentGuide.activeBackground1': `${tint}26`,
      'editorWidget.background': widget,
      'editorWidget.border': `${tint}1a`,
      'editorSuggestWidget.background': widget,
      'editorSuggestWidget.selectedBackground': `${accent}33`,
      'editorHoverWidget.background': widget,
      'editorGutter.background': bg,
      'scrollbarSlider.background': `${tint}14`,
      'scrollbarSlider.hoverBackground': `${tint}24`,
      'diffEditor.insertedTextBackground': `${v('--ed-ok')}26`,
      'diffEditor.removedTextBackground': `${v('--ed-bad')}26`,
      'diffEditor.insertedLineBackground': `${v('--ed-ok')}14`,
      'diffEditor.removedLineBackground': `${v('--ed-bad')}14`,
      focusBorder: `${accent}80`,
    },
  });
}
