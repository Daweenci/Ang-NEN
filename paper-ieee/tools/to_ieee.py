"""Converts the chapters of the thesis-template paper into the body of the
IEEEtran term-paper template. Usage: python3 to_ieee.py <thesis tex dir> <out file>"""
import re
import sys
from pathlib import Path

src = Path(sys.argv[1])
out = Path(sys.argv[2])
chapters = ['01-einleitung', '02-grundlagen', '03-aufgabe', '04-architektur', '05-backend',
            '06-frontend', '07-umsetzung', '08-diskussion', '09-fazit']


def convert(text: str) -> str:
    # heading levels: chapter -> section -> subsection -> subsubsection
    text = text.replace(r'\subsection{', r'\subsubsection{')
    text = text.replace(r'\section{', r'\subsection{')
    text = text.replace(r'\chapter{', r'\section{')
    # references to chapters become references to sections
    text = re.sub(r'\bder Kapitel~\\ref', r'der Abschnitte~\\ref', text)  # plural
    text = re.sub(r'Kapitel~\\ref', r'Abschnitt~\\ref', text)
    text = re.sub(r'Kapitel (\\ref)', r'Abschnitt \1', text)
    # \X is already taken in this template: the source placeholder becomes \quelle
    text = re.sub(r'\\X(?![A-Za-z])', r'\\quelle', text)
    # IEEEtran's description list has a fixed label width: use itemize with bold labels
    text = text.replace(r'\begin{description}', r'\begin{itemize}').replace(r'\end{description}', r'\end{itemize}')
    def item_label(m):
        label = m.group(1).rstrip(':')
        return '\\item \\textbf{' + label + '}: '
    text = re.sub(r'\\item\[((?:[^\[\]]|\{[^}]*\})*)\]\s*', item_label, text)
    # IEEEtran adds its own period after run-in paragraph titles
    text = re.sub(r'\\paragraph\{(.*?)\.\}', r'\\paragraph{\1}', text)
    text = text.replace('Dieses Kapitel beschreibt', 'Dieser Abschnitt beschreibt')
    # glossaries -> acronym package
    text = re.sub(r'\\glspl\{([^}]*)\}', r'\\acp{\1}', text)
    text = re.sub(r'\\gls\{([^}]*)\}', r'\\ac{\1}', text)
    # the thesis template uses bilder/screenshots, here everything lies in img/
    text = text.replace(r'\screenshot[0.8\linewidth]', r'\screenshot[\linewidth]')

    # figures: TikZ drawings and DevTools screenshots span both columns
    def fig(m):
        body = m.group(1)
        wide = 'tikzpicture' in body or 'devtools' in body
        env = 'figure*' if wide else 'figure'
        return f'\\begin{{{env}}}[!t]{body}\\end{{{env}}}'
    text = re.sub(r'\\begin\{figure\}\[ht\](.*?)\\end\{figure\}', fig, text, flags=re.S)

    # tables with more than two columns or long cells span both columns
    def tab(m):
        body = m.group(1)
        if 'tab:aufteilung' in body:
            return f'\\begin{{table}}[!t]{body}\\end{{table}}'
        return f'\\begin{{table*}}[!t]{body}\\end{{table*}}'
    text = re.sub(r'\\begin\{table\}\[ht\](.*?)\\end\{table\}', tab, text, flags=re.S)

    # long listings become floating listings over both columns
    def lst(m):
        opts, body = m.group(1), m.group(2)
        longest = max((len(line) for line in body.splitlines()), default=0)
        if longest > 62:
            opts = opts + ', float=*tb'
        return f'\\begin{{lstlisting}}[{opts}]{body}\\end{{lstlisting}}'
    text = re.sub(r'\\begin\{lstlisting\}\[(.*?)\](.*?)\\end\{lstlisting\}', lst, text, flags=re.S)
    text = re.sub(r'  numbers=none\n\]\{listings/', '  numbers=none,\n  float=*tb\n]{listings/', text)
    return text


parts = []
for name in chapters:
    parts.append(f'% ===== {name} =====\n' + convert((src / 'kapitel' / f'{name}.tex').read_text(encoding='utf-8')))

appendix = []
for name in ['anhang-a', 'anhang-b', 'anhang-c']:
    t = convert((src / 'kapitel' / f'{name}.tex').read_text(encoding='utf-8'))
    # longtable does not work in two-column mode: use table* floats instead
    lines, res, skip = t.split('\n'), [], False
    for i, line in enumerate(lines):
        st = line.strip()
        if st.startswith('{\\sffamily\\footnotesize') or (st == '}' and res and res[-1].strip() == '\\end{table*}'):
            continue
        if st.startswith('\\begin{longtable}'):
            spec = st[len('\\begin{longtable}'):]
            cap = lines[i + 1].strip().rstrip('\\')
            res += ['\\begin{table*}[!t]', '\\centering', cap, '\\sffamily\\footnotesize', '\\begin{tabular}' + spec, '\\toprule']
            skip = 'header'
            continue
        if skip == 'header':
            if st.startswith('\\caption'):
                continue
            if st == '\\toprule':
                skip = 'copyhead'
            continue
        if skip == 'copyhead':
            res.append(line)
            if st == '\\midrule':
                # only tables with a repeated header (\\endhead) have lines to drop
                rest = [l.strip() for l in lines[i + 1:]]
                end = rest.index('\\end{longtable}')
                skip = 'drop' if '\\endhead' in rest[:end] else False
            continue
        if skip == 'drop':
            if st == '\\endhead':
                skip = False
            continue
        if st == '\\end{longtable}':
            res += ['\\end{tabular}', '\\end{table*}']
            continue
        res.append(line)
    t = '\n'.join(res)
    appendix.append(t)

out.write_text('\n\n'.join(parts) + '\n\n% ===== Anhang =====\n\\appendices\n' + '\n\n'.join(appendix), encoding='utf-8')
print('written', out, sum(len(p) for p in parts))
