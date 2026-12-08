import gulp from 'gulp';
import ts from 'gulp-typescript';

export function assets() {
  // Gulp 5 defaults to UTF-8; preserve image bytes when copying static assets.
  return gulp.src('./src/public/**/*.*', { encoding: false }).pipe(gulp.dest('./dist/public'));
}

export function views() {
  return gulp.src('./src/views/**/*.ejs').pipe(gulp.dest('./dist/views'));
}

export function scriptsAssets() {
  return gulp.src('./src/scripts/**/*.txt').pipe(gulp.dest('./dist/scripts'));
}

export function adminComponents() {
  return gulp.src('./src/admin-panel/components/**/*.{jsx,js}').pipe(gulp.dest('./dist/admin-panel/components'));
}

function finish(done) {
  console.log('gulp done');
  done();
}

export default gulp.series(assets, views, scriptsAssets, adminComponents, finish);
