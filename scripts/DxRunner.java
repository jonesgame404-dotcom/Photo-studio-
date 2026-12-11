import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * Entry shim for legacy dx.jar: propagates com.android.dx.command.dexer.Main's Integer exit code.
 * (dx calls System.exit on some paths and returns Integer on others.)
 */
public final class DxRunner {
    private DxRunner() {}

    public static void main(String[] args) throws Exception {
        Class<?> mainClass = Class.forName("com.android.dx.command.dexer.Main");
        Method main = mainClass.getMethod("main", String[].class);
        try {
            Object result = main.invoke(null, new Object[] { args });
            if (result instanceof Integer) {
                int code = ((Integer) result).intValue();
                if (code != 0) System.exit(code);
            }
        } catch (InvocationTargetException ex) {
            Throwable cause = ex.getCause();
            if (cause instanceof Exception) throw (Exception) cause;
            throw ex;
        }
    }
}
