"""Run after `npx cap add android`: permissions (location, camera for scanning a team's QR code and for photos on the trail) and the app icon."""
import glob, os, shutil, sys

root = os.path.dirname(os.path.abspath(__file__))
main = os.path.join(root, 'android', 'app', 'src', 'main')

mf = os.path.join(main, 'AndroidManifest.xml')
s = open(mf, encoding='utf-8').read()
add = ''
# READ_MEDIA_IMAGES: the album pictures taken during a track are offered for adding to it (PhotoPickPlugin)
for perm in ('ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'POST_NOTIFICATIONS', 'REQUEST_IGNORE_BATTERY_OPTIMIZATIONS', 'CAMERA', 'READ_MEDIA_IMAGES'):
    if perm not in s:
        add += '    <uses-permission android:name="android.permission.%s" />\n' % perm
# photos taken in the app also go to the phone's album; Android 9 and older need these for it (newer ones need nothing)
for perm, top in (('WRITE_EXTERNAL_STORAGE', 29), ('READ_EXTERNAL_STORAGE', 32)):
    if perm not in s:
        add += '    <uses-permission android:name="android.permission.%s" android:maxSdkVersion="%d" />\n' % (perm, top)
if 'hardware.location.gps' not in s:
    add += '    <uses-feature android:name="android.hardware.location.gps" />\n'
if 'hardware.camera' not in s:  # a phone without a camera can still install the app
    add += '    <uses-feature android:name="android.hardware.camera" android:required="false" />\n'
if '</manifest>' not in s:
    sys.exit('AndroidManifest.xml has no closing tag')
open(mf, 'w', encoding='utf-8', newline='\n').write(s.replace('</manifest>', add + '</manifest>'))

# The app's own native part: the plugin source next to this script, named to the app in MainActivity.
acts = glob.glob(os.path.join(main, 'java', '**', 'MainActivity.java'), recursive=True)
if len(acts) != 1:
    sys.exit('MainActivity.java not found: %r' % acts)
if 'package tw.hiking3d.app;' not in open(acts[0], encoding='utf-8').read():
    sys.exit('MainActivity.java is in another package than PhotoPickPlugin.java')
shutil.copyfile(os.path.join(root, 'PhotoPickPlugin.java'), os.path.join(os.path.dirname(acts[0]), 'PhotoPickPlugin.java'))
open(acts[0], 'w', encoding='utf-8', newline='\n').write('''package tw.hiking3d.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PhotoPickPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
''')
print('native part added: PhotoPickPlugin')

# plain PNG icons; the adaptive-icon definitions would otherwise keep the default picture
res = os.path.join(main, 'res')
shutil.rmtree(os.path.join(res, 'mipmap-anydpi-v26'), ignore_errors=True)
icon = os.path.join(root, '..', 'icons', 'yushan-192.png')
n = 0
for d in glob.glob(os.path.join(res, 'mipmap-*')):
    for name in ('ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png'):
        shutil.copyfile(icon, os.path.join(d, name)); n += 1
print('manifest additions:\n' + add + 'icons written: %d' % n)

# The signing key: always the one the workflow writes from the repository secret, so that a new APK installs over the
# old one. Named here because the build did not pick it up from the default place by itself.
bg = os.path.join(root, 'android', 'app', 'build.gradle')
g = open(bg, encoding='utf-8').read()
if 'hk3dKey' not in g:
    g += '''
android {
    signingConfigs {
        debug {
            def hk3dKey = new File(System.getProperty('user.home'), '.android/debug.keystore')
            if (!hk3dKey.exists()) { throw new GradleException('signing key missing: ' + hk3dKey) }
            storeFile hk3dKey
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
            storeType 'pkcs12'
        }
    }
}
'''
    open(bg, 'w', encoding='utf-8', newline='\n').write(g)
    print('signing config added')
