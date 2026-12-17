#!/bin/sh
set -eu

output=${1:?Usage: sh pages/build.sh OUTPUT_DIRECTORY}
mkdir -p "$output/dashboard"
cp pages/index.html pages/styles.css HOMELAB_SRE_SPEC.html "$output/"
cp dashboard/app.js dashboard/sample-data.js dashboard/styles.css "$output/dashboard/"
sed 's/<html lang="en">/<html lang="en" data-records="sample">/' dashboard/index.html > "$output/dashboard/index.html"
