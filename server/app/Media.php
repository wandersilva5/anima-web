<?php
declare(strict_types=1);

/**
 * Armazenamento das imagens: master otimizado + derivadas.
 * Layout: media/{o,d,t}/aa/bb/<sha256>.<ext>
 *
 * O master (o/) e gravado com no maximo MASTER_MAXpx em WebP: a otimizacao
 * acontece na hora do upload, para caber na cota de disco do hosting (as
 * originais em resolucao completa continuam apenas no PC de origem).
 * O display (d/) so recebe arquivo quando o master ultrapassa DISPLAY_MAX;
 * caso contrario path_disp aponta para o proprio master e nada e duplicado.
 */
final class Media
{
    public const MASTER_MAX = 1024;
    public const MASTER_QUALITY = 86;
    public const DISPLAY_MAX = 1440;
    public const THUMB_MAX = 480;
    public const WEBP_QUALITY = 82;
    public const THUMB_QUALITY = 75;

    public static function shard(string $sha): string
    {
        return substr($sha, 0, 2) . '/' . substr($sha, 2, 2);
    }

    public static function absolute(string $relative): string
    {
        return Config::mediaPath($relative);
    }

    public static function url(string $relative): string
    {
        return Config::mediaUrl($relative);
    }

    /**
     * URL com a versao do arquivo (mtime) no final.
     * Necessario porque o navegador e o service worker guardam a midia por muito tempo:
     * depois de girar a imagem o endereco muda e o cache antigo e descartado.
     */
    public static function versionedUrl(string $relative): string
    {
        $url = self::url($relative);
        $path = self::absolute($relative);
        $mtime = is_file($path) ? filemtime($path) : false;
        if ($mtime === false) {
            return $url;
        }
        return $url . (str_contains($url, '?') ? '&' : '?') . 'v=' . $mtime;
    }

    /**
     * Gira o arquivo original em 90 graus e devolve as novas dimensoes.
     * O arquivo e reescrito no mesmo caminho: PNG/WebP sao sem perda, JPEG sai com qualidade 92.
     *
     * @return array{width:int,height:int}
     */
    public static function rotateFile(string $relative, string $direction): array
    {
        $path = self::absolute($relative);
        if (!is_file($path)) {
            throw new RuntimeException('Arquivo original nao encontrado.');
        }

        $info = @getimagesize($path);
        if ($info === false) {
            throw new RuntimeException('Arquivo de imagem invalido.');
        }
        $type = (int) $info[2];

        $image = self::load($path, $type);
        if ($image === null) {
            throw new RuntimeException('Formato de imagem nao suportado pelo GD.');
        }
        imagealphablending($image, false);
        imagesavealpha($image, true);

        // imagerotate gira no sentido horario com angulo positivo.
        $rotated = imagerotate($image, $direction === 'ccw' ? 90 : -90, 0);
        imagedestroy($image);
        if (!$rotated instanceof GdImage) {
            throw new RuntimeException('Falha ao girar a imagem.');
        }
        imagealphablending($rotated, false);
        imagesavealpha($rotated, true);

        $written = match ($type) {
            IMAGETYPE_PNG => imagepng($rotated, $path, 6),
            IMAGETYPE_JPEG => imagejpeg($rotated, $path, 92),
            IMAGETYPE_WEBP => function_exists('imagewebp') ? imagewebp($rotated, $path, 92) : false,
            default => false,
        };

        $width = imagesx($rotated);
        $height = imagesy($rotated);
        imagedestroy($rotated);

        if (!$written) {
            throw new RuntimeException('Falha ao gravar a imagem girada.');
        }

        @chmod($path, 0644);
        clearstatcache(true, $path);

        return ['width' => $width, 'height' => $height];
    }

    /**
     * Recorta o arquivo para a proporcao pedida (largura/altura).
     * Sem $rect, recorta no centro (maior retangulo com a proporcao que cabe
     * na imagem); com $rect, usa exatamente o retangulo informado, em pixels
     * da imagem original. O arquivo e reescrito no mesmo caminho, igual a
     * rotacao: a original em resolucao completa continua apenas no PC.
     *
     * @param float $ratio Largura dividida pela altura (ex.: 16/9).
     * @param array{x:int,y:int,width:int,height:int}|null $rect
     * @return array{width:int,height:int}
     */
    public static function cropFile(string $relative, float $ratio, ?array $rect = null): array
    {
        if ($ratio <= 0) {
            throw new InvalidArgumentException('Proporcao de recorte invalida.');
        }

        $path = self::absolute($relative);
        if (!is_file($path)) {
            throw new RuntimeException('Arquivo original nao encontrado.');
        }

        $info = @getimagesize($path);
        if ($info === false) {
            throw new RuntimeException('Arquivo de imagem invalido.');
        }
        $type = (int) $info[2];
        $width = (int) $info[0];
        $height = (int) $info[1];

        $image = self::load($path, $type);
        if ($image === null) {
            throw new RuntimeException('Formato de imagem nao suportado pelo GD.');
        }

        if ($rect === null) {
            // Maior retangulo centrado que cabe na imagem com a proporcao alvo:
            // de um quadrado 1:1 sai, por exemplo, 16:9 (faixa horizontal) ou
            // 9:16 (faixa vertical), sem ampliar nada.
            if ($width / $height > $ratio) {
                $cropH = $height;
                $cropW = max(1, (int) round($height * $ratio));
            } else {
                $cropW = $width;
                $cropH = max(1, (int) round($width / $ratio));
            }
            $x = (int) floor(($width - $cropW) / 2);
            $y = (int) floor(($height - $cropH) / 2);
        } else {
            $x = (int) $rect['x'];
            $y = (int) $rect['y'];
            $cropW = (int) $rect['width'];
            $cropH = (int) $rect['height'];

            if ($cropW < 1 || $cropH < 1) {
                throw new InvalidArgumentException('Recorte invalido: area menor que 1px.');
            }
            if ($x < 0 || $y < 0 || $x + $cropW > $width || $y + $cropH > $height) {
                throw new InvalidArgumentException('Recorte fora dos limites da imagem.');
            }
            // Tolerancia para o arredondamento feito pelo navegador ao converter
            // as coordenadas da tela em pixels da original.
            if (abs(($cropW / $cropH) - $ratio) > $ratio * 0.02) {
                throw new InvalidArgumentException('Proporcao do recorte nao confere com a pedida.');
            }
        }

        // Canvas transparente + imagecopy: preserva alfa do PNG como no resize().
        $cropped = imagecreatetruecolor($cropW, $cropH);
        imagealphablending($cropped, false);
        imagesavealpha($cropped, true);
        $transparent = imagecolorallocatealpha($cropped, 0, 0, 0, 127);
        imagefilledrectangle($cropped, 0, 0, $cropW, $cropH, $transparent);
        imagecopy($cropped, $image, 0, 0, $x, $y, $cropW, $cropH);
        imagedestroy($image);

        $written = match ($type) {
            IMAGETYPE_PNG => imagepng($cropped, $path, 6),
            IMAGETYPE_JPEG => imagejpeg($cropped, $path, 92),
            IMAGETYPE_WEBP => function_exists('imagewebp') ? imagewebp($cropped, $path, 92) : false,
            default => false,
        };

        $outWidth = imagesx($cropped);
        $outHeight = imagesy($cropped);
        imagedestroy($cropped);

        if (!$written) {
            throw new RuntimeException('Falha ao gravar a imagem recortada.');
        }

        @chmod($path, 0644);
        clearstatcache(true, $path);

        return ['width' => $outWidth, 'height' => $outHeight];
    }

    /**
     * Grava o master ja otimizado: redimensiona para MASTER_MAX e regrava em
     * WebP (fallback JPEG/PNG quando o GD nao tem WebP). WebP ja dentro do
     * limite e arquivado sem reencode. Retorna o caminho relativo final.
     */
    public static function storeOriginal(string $tmpPath, string $sha, string $ext = 'png'): string
    {
        $base = 'o/' . self::shard($sha) . '/';
        $outExt = $ext;
        $encoded = false;

        $info = @getimagesize($tmpPath);
        if ($info !== false) {
            $side = max((int) $info[0], (int) $info[1]);
            $type = (int) $info[2];

            if ($type === IMAGETYPE_WEBP
                && $side <= self::MASTER_MAX
                && function_exists('imagecreatefromwebp')
            ) {
                $outExt = 'webp';
            } else {
                $image = self::load($tmpPath, $type);
                if ($image !== null) {
                    if ($side > self::MASTER_MAX) {
                        $smaller = self::resize($image, self::MASTER_MAX);
                        imagedestroy($image);
                        $image = $smaller;
                    }
                    $outExt = function_exists('imagewebp')
                        ? 'webp'
                        : ($type === IMAGETYPE_JPEG ? 'jpg' : 'png');
                    self::save(
                        $image,
                        self::absolute($base . $sha . '.' . $outExt),
                        $outExt === 'webp' ? self::MASTER_QUALITY : 92,
                        $outExt,
                    );
                    imagedestroy($image);
                    $encoded = true;
                }
            }
        }

        $relative = $base . $sha . '.' . $outExt;
        if (!$encoded) {
            // Ja otimizado (WebP no limite) ou GD nao le o formato: grava como chegou.
            $target = self::absolute($relative);
            Config::ensureDir(dirname($target));
            if (!is_file($target)) {
                if (!move_uploaded_file($tmpPath, $target) && !@copy($tmpPath, $target)) {
                    throw new RuntimeException('Falha ao gravar o arquivo original.');
                }
            }
        }
        if (is_file($tmpPath)) {
            @unlink($tmpPath);
        }
        @chmod(self::absolute($relative), 0644);
        return $relative;
    }

    /**
     * Gera display + thumb e devolve os caminhos relativos.
     *
     * @return array{disp:string,thumb:string,width:int,height:int}
     */
    public static function derive(string $origRelative, string $sha): array
    {
        $source = self::absolute($origRelative);
        $info = @getimagesize($source);
        if ($info === false) {
            throw new RuntimeException('Arquivo de imagem invalido.');
        }
        [$width, $height] = $info;

        $image = self::load($source, (int) $info[2]);
        if ($image === null) {
            throw new RuntimeException('Formato de imagem nao suportado pelo GD.');
        }

        $ext = function_exists('imagewebp') ? 'webp' : 'jpg';
        $thumbRelative = 't/' . self::shard($sha) . '/' . $sha . '.' . $ext;

        // Display compartilhado: se o master ja cabe em DISPLAY_MAX, o banco
        // aponta path_disp para o proprio original e nao nasce arquivo em d/.
        $dispRelative = $origRelative;
        if (max($width, $height) > self::DISPLAY_MAX) {
            $dispRelative = 'd/' . self::shard($sha) . '/' . $sha . '.' . $ext;
            $disp = self::resize($image, self::DISPLAY_MAX);
            self::save($disp, self::absolute($dispRelative), self::WEBP_QUALITY, $ext);
            imagedestroy($disp);
        }

        $thumb = self::resize($image, self::THUMB_MAX);
        self::save($thumb, self::absolute($thumbRelative), self::THUMB_QUALITY, $ext);
        imagedestroy($thumb);

        imagedestroy($image);

        return ['disp' => $dispRelative, 'thumb' => $thumbRelative, 'width' => $width, 'height' => $height];
    }

    private static function load(string $path, int $type): ?GdImage
    {
        $image = match ($type) {
            IMAGETYPE_PNG => @imagecreatefrompng($path),
            IMAGETYPE_JPEG => @imagecreatefromjpeg($path),
            IMAGETYPE_WEBP => function_exists('imagecreatefromwebp') ? @imagecreatefromwebp($path) : false,
            default => false,
        };
        return $image instanceof GdImage ? $image : null;
    }

    private static function resize(GdImage $image, int $max): GdImage
    {
        $width = imagesx($image);
        $height = imagesy($image);
        $scale = min(1.0, $max / max($width, $height));
        $targetW = max(1, (int) round($width * $scale));
        $targetH = max(1, (int) round($height * $scale));

        $canvas = imagecreatetruecolor($targetW, $targetH);
        imagealphablending($canvas, false);
        imagesavealpha($canvas, true);
        $transparent = imagecolorallocatealpha($canvas, 0, 0, 0, 127);
        imagefilledrectangle($canvas, 0, 0, $targetW, $targetH, $transparent);
        imagecopyresampled($canvas, $image, 0, 0, 0, 0, $targetW, $targetH, $width, $height);

        return $canvas;
    }

    private static function save(GdImage $image, string $target, int $quality, string $ext): void
    {
        Config::ensureDir(dirname($target));
        $ok = match ($ext) {
            'webp' => imagewebp($image, $target, $quality),
            'png' => imagepng($image, $target, 6),
            default => imagejpeg($image, $target, $quality),
        };
        if (!$ok) {
            throw new RuntimeException('Falha ao gravar a derivada: ' . basename($target));
        }
        @chmod($target, 0644);
    }

    public static function removeRelative(?string $relative): void
    {
        if ($relative === null || $relative === '') {
            return;
        }
        $path = self::absolute($relative);
        $base = realpath(Config::mediaPath()) ?: Config::mediaPath();
        $real = realpath($path);
        if ($real !== false && str_starts_with($real, $base)) {
            @unlink($real);
        }
    }

    private const STREAM_TYPES = [
        'webp' => 'image/webp',
        'jpg' => 'image/jpeg',
        'jpeg' => 'image/jpeg',
        'png' => 'image/png',
        'gif' => 'image/gif',
    ];

    /**
     * Entrega o arquivo de midia apenas para quem tem sessao ativa.
     * A rota /media/<caminho> passa pelo front controller; nada em media/ e publico.
     */
    public static function stream(string $relative): never
    {
        $relative = str_replace('\\', '/', rawurldecode($relative));
        $extension = strtolower(pathinfo($relative, PATHINFO_EXTENSION));
        if (
            !isset(self::STREAM_TYPES[$extension])
            || str_contains($relative, '..')
            || str_starts_with($relative, '/')
        ) {
            Http::error('not_found', 'Midia nao encontrada.', 404);
        }

        $base = realpath(Config::mediaPath());
        $file = realpath(Config::mediaPath($relative));
        if (
            $base === false
            || $file === false
            || !is_file($file)
            || !str_starts_with($file, $base . DIRECTORY_SEPARATOR)
        ) {
            Http::error('not_found', 'Midia nao encontrada.', 404);
        }

        $size = (int) filesize($file);
        $mtime = (int) filemtime($file);
        $etag = '"' . substr(hash('sha256', $relative . ':' . $size . ':' . $mtime), 0, 32) . '"';

        if (trim((string) ($_SERVER['HTTP_IF_NONE_MATCH'] ?? '')) === $etag) {
            http_response_code(304);
            exit;
        }

        header('Content-Type: ' . self::STREAM_TYPES[$extension]);
        header('Content-Length: ' . $size);
        header('ETag: ' . $etag);
        header('Last-Modified: ' . gmdate('D, d M Y H:i:s', $mtime) . ' GMT');
        header('Cache-Control: private, max-age=604800, immutable');

        while (ob_get_level() > 0) {
            ob_end_clean();
        }
        readfile($file);
        exit;
    }

    public static function storageStats(): array
    {
        $bytes = (int) Db::value('SELECT COALESCE(SUM(bytes), 0) FROM images', [], 0);
        return [
            'bytes_original' => $bytes,
            'bytes_total_estimate' => (int) round($bytes * 1.22),
            'count' => (int) Db::value('SELECT COUNT(*) FROM images', [], 0),
        ];
    }
}
