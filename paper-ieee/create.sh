#!/bin/sh
# Builds the two-column (IEEEtran) version from the chapters in ../paper/tex.
# The text is not edited here: tools/to_ieee.py converts the chapters into tex/inhalt.tex.
# Abstract and acronym list in tex/seminararbeit.tex are copies and have to be kept in sync by hand.
set -e
cd "$(dirname "$0")"
SRC=../paper/tex
cp "$SRC/literatur.bib" tex/literatur.bib
rm -rf tex/img tex/listings
mkdir tex/img
cp "$SRC"/bilder/screenshots/*.png tex/img/
cp -R "$SRC/listings" tex/listings
python3 tools/to_ieee.py "$SRC" tex/inhalt.tex
cd tex && make
